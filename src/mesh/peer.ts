/**
 * One RTCPeerConnection to one member, with:
 *  - three negotiated DataChannels (ctrl, chat, file),
 *  - "perfect negotiation" (polite = smaller peer id) so both sides may
 *    renegotiate at any time without glare deadlocks,
 *  - non-trickle ICE: a description is only sent once gathering completes
 *    (or has found a server-reflexive or relay candidate), so a single
 *    message carries everything,
 *  - an in-band handshake on ctrl (signed post-quantum KEM keys, then a
 *    ciphertext each way) that upgrades every channel to a SecureChannel
 *    bound to both DTLS fingerprints (see crypto/session.ts),
 *  - after that, renegotiation travels over the encrypted ctrl channel; the
 *    external path (signaling or mesh) is only used to bootstrap and when the
 *    connection is down (ICE restart).
 */
import { type Bytes, bytes, fromB64u, toB64u } from "../crypto/bytes";
import {
  Handshake,
  type Identity,
  normalizeFingerprint,
  type PeerSession,
  type SecureChannel,
} from "../crypto/session";
import {
  CHANNELS,
  type ChannelLabel,
  type CtrlMessage,
  decodeCtrl,
  decodeFrame,
  decodeGossip,
  encodeFrame,
  type Frame,
  type GossipFrame,
  PROTOCOL_VERSION,
} from "./protocol";

export type PeerState = "connecting" | "securing" | "connected" | "reconnecting" | "closed";

export interface Description {
  type: "offer" | "answer";
  sdp: string;
}

export interface PeerOptions {
  identity: Identity;
  /** Unknown ("") only for a manual offer, until the answer tells who took it. */
  remoteId: string;
  bindKey: Uint8Array;
  rtcConfig: RTCConfiguration;
  initiator: boolean;
  session: string;
  PC?: typeof RTCPeerConnection;
  /** After this long, stop gathering as soon as a candidate that crosses NATs is there. */
  gatherTimeoutMs?: number;
  /** Stop gathering after this long whatever was found. */
  gatherCapMs?: number;
  /** Give up on a connection that never got secured after this long (manual pairing needs minutes). */
  connectTimeoutMs?: number;
  /** When to send an unanswered first offer again, in case it or its answer was lost (none for manual codes). */
  offerResendMs?: readonly number[];
}

export interface PeerEvents {
  state(peer: Peer, state: PeerState): void;
  /** A description that must travel outside the (unavailable) ctrl channel. */
  signal(peer: Peer, desc: Description): void;
  ctrl(peer: Peer, msg: CtrlMessage): void;
  gossip(peer: Peer, frame: GossipFrame): void;
  file(peer: Peer, frame: Frame): void;
  track(peer: Peer, ev: RTCTrackEvent): void;
}

const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
const PING_MS = 5000;
const SILENT_MS = 15_000;
const DISCONNECTED_GRACE_MS = 4000;
const GIVE_UP_MS = 45_000;
const CONNECT_TIMEOUT_MS = 15_000;
const GATHER_MS = 3000;
const GATHER_CAP_MS = 8000;
/** TURN allocations take longer than STUN answers. */
const GATHER_CAP_TURN_MS = 10_000;
/** Well inside CONNECT_TIMEOUT_MS, so a lost message costs seconds instead of a whole new attempt. */
const OFFER_RESEND_MS = [5000, 10_000];

function hasTurn(config: RTCConfiguration): boolean {
  return (config.iceServers ?? []).some((s) => [s.urls].flat().some((u) => /^turns?:/i.test(u)));
}

/** First `a=fingerprint:` line of an SDP, normalized. */
export function sdpFingerprint(sdp: string | undefined): string {
  const m = sdp?.match(/^a=fingerprint:(\S+ \S+)\s*$/m);
  return m?.[1] ? normalizeFingerprint(m[1]) : "";
}

export class Peer {
  readonly pc: RTCPeerConnection;
  remoteId: string;
  readonly session: string;
  readonly initiator: boolean;
  state: PeerState = "connecting";
  secure: PeerSession | null = null;
  localFp = "";
  remoteFp = "";
  rtt: number | null = null;
  /** The connection goes through a TURN relay (set from stats by the media layer). */
  relayed = false;

  private readonly channels = {} as Record<ChannelLabel, RTCDataChannel>;
  private readonly secureChannels = {} as Record<ChannelLabel, SecureChannel>;
  private readonly tx = {
    ctrl: Promise.resolve(),
    chat: Promise.resolve(),
    file: Promise.resolve(),
  };
  private readonly rx = {
    ctrl: Promise.resolve(),
    chat: Promise.resolve(),
    file: Promise.resolve(),
  };
  private handshake: Promise<Handshake> | null = null;
  private makingOffer = false;
  private ignoreOffer = false;
  private channelsCreated = false;
  private lastHeard = Date.now();
  private readonly createdAt = Date.now();
  private downSince: number | null = null;
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private readonly resendTimers: ReturnType<typeof setTimeout>[] = [];
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  /** The answerer's last remote offer and our answer to it: a copy of that offer means the answer was lost. */
  private remoteOffer = "";
  private answer: Description | null = null;

  constructor(
    private readonly o: PeerOptions,
    private readonly events: PeerEvents,
  ) {
    const PC = o.PC ?? RTCPeerConnection;
    this.remoteId = o.remoteId;
    this.session = o.session;
    this.initiator = o.initiator;
    this.pc = new PC({ bundlePolicy: "max-bundle", ...o.rtcConfig });
    this.pc.onnegotiationneeded = () => void this.negotiate();
    this.pc.ontrack = (ev) => this.events.track(this, ev);
    this.pc.onconnectionstatechange = () => this.onConnectionState();
    if (o.initiator) this.createChannels();
    this.timers.push(setInterval(() => this.tick(), PING_MS));
  }

  get polite(): boolean {
    return this.o.identity.peerId < this.remoteId;
  }

  get ready(): boolean {
    return this.state === "connected" || this.state === "reconnecting";
  }

  /** Manual offers learn their remote peer from the answer. */
  bind(remoteId: string): void {
    if (!this.remoteId) this.remoteId = remoteId;
  }

  private createChannels(): void {
    if (this.channelsCreated) return;
    this.channelsCreated = true;
    for (const label of Object.keys(CHANNELS) as ChannelLabel[]) {
      const dc = this.pc.createDataChannel(label, {
        negotiated: true,
        id: CHANNELS[label],
        ordered: true,
      });
      dc.binaryType = "arraybuffer";
      dc.bufferedAmountLowThreshold = LOW_WATER;
      dc.onmessage = (e) => this.onMessage(label, e.data as ArrayBuffer | string);
      // Every lane is required. A closed file channel cannot reopen by itself:
      // retire the link so the room can establish a new authenticated session and resume.
      dc.onclose = () => this.close(`${label} channel closed`);
      dc.onerror = (e) => {
        e.preventDefault();
        this.close(`${label} channel error`);
      };
      if (label === "ctrl") dc.onopen = () => void this.startHandshake();
      this.channels[label] = dc;
    }
  }

  // ── negotiation ───────────────────────────────────────────────────────────

  /**
   * Waits for ICE gathering. Past the first few seconds, a description without
   * a server-reflexive candidate (a relay one with TURN) would only work on the
   * same network: slow STUN/TURN answers (mobile, VPN) are worth a few more seconds.
   */
  private gathered(): Promise<void> {
    if (this.pc.iceGatheringState === "complete") return Promise.resolve();
    const turn = hasTurn(this.o.rtcConfig);
    const useful = turn ? / typ relay/ : / typ (srflx|relay)/;
    return new Promise((resolve) => {
      let late = false;
      const done = () => {
        clearTimeout(soft);
        clearTimeout(cap);
        this.pc.removeEventListener("icegatheringstatechange", check);
        this.pc.removeEventListener("icecandidate", check);
        resolve();
      };
      const check = () => {
        if (
          this.pc.iceGatheringState === "complete" ||
          (late && useful.test(this.pc.localDescription?.sdp ?? ""))
        )
          done();
      };
      const soft = setTimeout(() => {
        late = true;
        check();
      }, this.o.gatherTimeoutMs ?? GATHER_MS);
      const cap = setTimeout(
        done,
        this.o.gatherCapMs ?? (turn ? GATHER_CAP_TURN_MS : GATHER_CAP_MS),
      );
      this.pc.addEventListener("icegatheringstatechange", check);
      this.pc.addEventListener("icecandidate", check);
    });
  }

  private async negotiate(): Promise<void> {
    if (this.state === "closed") return;
    // The answerer of the very first exchange waits for the offer.
    if (!this.o.initiator && !this.pc.remoteDescription) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      if (this.pc.signalingState !== "have-local-offer") return;
      await this.gathered();
      this.emitDescription();
    } catch (err) {
      this.log(err);
    } finally {
      this.makingOffer = false;
    }
  }

  private emitDescription(): void {
    const d = this.pc.localDescription;
    if (!d || (d.type !== "offer" && d.type !== "answer")) return;
    this.localFp ||= sdpFingerprint(d.sdp);
    const desc: Description = { type: d.type, sdp: d.sdp };
    if (
      this.secure &&
      this.pc.connectionState === "connected" &&
      this.channels.ctrl?.readyState === "open"
    ) {
      void this.sendCtrl({ t: "sdp", type: desc.type, sdp: desc.sdp });
    } else {
      this.events.signal(this, desc);
      if (desc.type === "answer") this.answer = desc;
      else if (this.o.initiator && !this.secure) this.resendOffer(desc);
    }
  }

  /** Sends the offer again while nothing answered it: one lost message must not cost the whole attempt. */
  private resendOffer(desc: Description): void {
    for (const ms of this.o.offerResendMs ?? OFFER_RESEND_MS) {
      const timer = setTimeout(() => {
        if (
          this.state !== "closed" &&
          !this.secure &&
          this.pc.signalingState === "have-local-offer" &&
          this.pc.localDescription?.sdp === desc.sdp
        )
          this.events.signal(this, desc);
      }, ms);
      this.resendTimers.push(timer);
    }
  }

  /**
   * True when `sdp` is a copy of the offer this not-yet-connected answerer already took: the
   * other side lost our answer, so it goes out again (once it exists: it may still be gathering).
   */
  repeatAnswer(sdp: string): boolean {
    if (this.o.initiator || this.secure || sdp !== this.remoteOffer) return false;
    if (this.answer && this.state !== "closed") this.events.signal(this, this.answer);
    return true;
  }

  private negotiation: Promise<void> = Promise.resolve();

  /**
   * Applies a remote description from any path (signaling, mesh or ctrl).
   * Descriptions are applied one at a time: an offer that arrives while the
   * previous answer is still being applied must not look like a collision.
   */
  acceptRemote(desc: Description): Promise<void> {
    if (desc.type === "offer" && desc.sdp !== this.remoteOffer) {
      this.remoteOffer = desc.sdp;
      this.answer = null;
    }
    const run = this.negotiation.then(() => this.applyRemote(desc));
    this.negotiation = run.catch(() => {});
    return run;
  }

  private async applyRemote(desc: Description): Promise<void> {
    if (this.state === "closed") return;
    const fp = sdpFingerprint(desc.sdp);
    if (this.remoteFp && fp && fp !== this.remoteFp) {
      // The DTLS identity of an established peer can never change: someone is tampering.
      this.close("fingerprint changed");
      return;
    }
    const collision =
      desc.type === "offer" && (this.makingOffer || this.pc.signalingState !== "stable");
    this.ignoreOffer = !this.polite && collision;
    if (this.ignoreOffer) return;
    try {
      await this.pc.setRemoteDescription(desc);
      this.remoteFp ||= fp;
      this.createChannels();
      if (desc.type === "offer") {
        await this.pc.setLocalDescription();
        await this.gathered();
        this.emitDescription();
      }
    } catch (err) {
      this.log(err);
    }
  }

  restartIce(): void {
    if (this.state === "closed") return;
    this.pc.restartIce();
  }

  private onConnectionState(): void {
    const s = this.pc.connectionState;
    clearTimeout(this.disconnectTimer);
    if (s === "connected") {
      this.downSince = null;
      if (this.state === "reconnecting") this.setState("connected");
    } else if (s === "disconnected" || s === "failed") {
      this.downSince ??= Date.now();
      if (this.secure) this.setState("reconnecting");
      // "disconnected" often heals by itself; "failed" needs an ICE restart now.
      this.disconnectTimer = setTimeout(
        () => this.restartIce(),
        s === "failed" ? 0 : DISCONNECTED_GRACE_MS,
      );
    } else if (s === "closed") {
      this.close("closed");
    }
  }

  private tick(): void {
    const now = Date.now();
    if (this.downSince !== null && now - this.downSince > GIVE_UP_MS) {
      this.close("unreachable");
      return;
    }
    if (!this.secure) {
      // Never connected (lost offer or answer, unreachable peer): give up so it can be retried.
      if (now - this.createdAt > (this.o.connectTimeoutMs ?? CONNECT_TIMEOUT_MS))
        this.close("timeout");
      return;
    }
    if (now - this.lastHeard > SILENT_MS && this.state === "connected")
      this.setState("reconnecting");
    void this.sendCtrl({ t: "ping", ts: now });
  }

  // ── handshake ─────────────────────────────────────────────────────────────

  private startHandshake(): Promise<Handshake> {
    this.handshake ??= (async () => {
      this.setState("securing");
      this.localFp ||= sdpFingerprint(this.pc.localDescription?.sdp);
      this.remoteFp ||= sdpFingerprint(this.pc.remoteDescription?.sdp);
      const hs = await Handshake.start({
        identity: this.o.identity,
        remotePeerId: this.remoteId,
        localFp: this.localFp,
        remoteFp: this.remoteFp,
        bindKey: this.o.bindKey,
      });
      const hello: CtrlMessage = {
        t: "hs",
        v: PROTOCOL_VERSION,
        idPub: toB64u(hs.hello.idPub),
        kemPub: toB64u(hs.hello.kemPub),
        commit: toB64u(hs.hello.commit),
        sig: toB64u(hs.hello.sig),
      };
      this.sendClear(hello);
      return hs;
    })();
    return this.handshake;
  }

  /** The handshake's own messages travel in clear text inside DTLS, before any key exists. */
  private sendClear(msg: CtrlMessage): void {
    // The connection may have been closed while the keys were generated.
    if (this.state !== "closed" && this.channels.ctrl?.readyState === "open")
      this.channels.ctrl.send(JSON.stringify(msg));
  }

  /** The peer's hello: check it, and send back a KEM ciphertext to its key. */
  private async acceptHello(msg: CtrlMessage): Promise<void> {
    if (msg.t !== "hs" || this.secure) return;
    try {
      const hs = await this.startHandshake();
      const ct = await hs.accept({
        idPub: fromB64u(msg.idPub),
        kemPub: fromB64u(msg.kemPub),
        commit: fromB64u(msg.commit),
        sig: fromB64u(msg.sig),
      });
      this.sendClear({ t: "kem", ct: toB64u(ct) });
    } catch (err) {
      this.log(err);
      this.close("handshake failed");
    }
  }

  /** The peer's ciphertext (after its hello): the session is up. */
  private async finishHandshake(msg: CtrlMessage): Promise<void> {
    if (msg.t !== "kem" || this.secure || this.state === "closed") return;
    try {
      const hs = await this.startHandshake();
      const session = await hs.finish(fromB64u(msg.ct));
      const labels = Object.keys(CHANNELS) as ChannelLabel[];
      const chans = await Promise.all(labels.map((l) => session.channel(l)));
      labels.forEach((l, i) => {
        this.secureChannels[l] = chans[i] as SecureChannel;
      });
      this.secure = session;
      this.lastHeard = Date.now();
      this.setState("connected");
      // The peer has committed to its SAS nonce (in its hello): ours can be revealed now.
      void this.sendCtrl({ t: "sas", nonce: toB64u(session.sas.nonce) });
    } catch (err) {
      this.log(err);
      this.close("handshake failed");
    }
  }

  // ── messages ──────────────────────────────────────────────────────────────

  private onMessage(label: ChannelLabel, data: ArrayBuffer | string): void {
    this.lastHeard = Date.now();
    if (this.state === "reconnecting" && this.pc.connectionState === "connected")
      this.setState("connected");
    if (typeof data === "string") {
      // The only cleartext messages (inside DTLS) are the handshake's hello and ciphertext.
      if (label !== "ctrl" || this.secure) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      const msg = decodeCtrl(parsed);
      if (msg?.t === "hs") this.rx.ctrl = this.rx.ctrl.then(() => this.acceptHello(msg));
      else if (msg?.t === "kem") this.rx.ctrl = this.rx.ctrl.then(() => this.finishHandshake(msg));
      return;
    }
    const buf = bytes(data);
    // Serial per channel: preserves order (the SecureChannel rejects reordering).
    this.rx[label] = this.rx[label].then(() => this.decrypt(label, buf));
  }

  private async decrypt(label: ChannelLabel, buf: Bytes): Promise<void> {
    const chan = this.secureChannels[label];
    if (!chan || this.state === "closed") return;
    let frame: Frame | null;
    try {
      frame = decodeFrame(await chan.decrypt(buf));
    } catch {
      // A message that fails authentication on an authenticated channel is an attack or a bug.
      this.close("decryption failed");
      return;
    }
    if (!frame) return;
    if (label === "file") {
      this.events.file(this, frame);
      return;
    }
    if (!("json" in frame)) return;
    if (label === "chat") {
      const g = decodeGossip(frame.json);
      if (g) this.events.gossip(this, g);
      return;
    }
    const msg = decodeCtrl(frame.json);
    if (!msg) return;
    if (msg.t === "ping") void this.sendCtrl({ t: "pong", ts: msg.ts });
    else if (msg.t === "pong") this.rtt = Date.now() - msg.ts;
    else if (msg.t === "sdp") void this.acceptRemote({ type: msg.type, sdp: msg.sdp });
    else if (msg.t === "bye") this.close("left");
    else if (msg.t === "sas") {
      // A nonce that does not open the peer's commitment: it changed its mind after seeing ours.
      if (!(await this.secure?.reveal(fromB64u(msg.nonce)))) this.close("sas commit mismatch");
    } else this.events.ctrl(this, msg);
  }

  /** Encrypts and sends, in order. Resolves once handed to the DataChannel. */
  send(label: ChannelLabel, frame: Frame): Promise<void> {
    const p = this.tx[label].then(async () => {
      const chan = this.secureChannels[label];
      const dc = this.channels[label];
      if (!chan) return;
      if (dc?.readyState !== "open") {
        if (this.state !== "closed") this.close(`${label} channel closed`);
        return;
      }
      const sealed = await chan.encrypt(encodeFrame(frame));
      if (dc.readyState !== "open") {
        if (this.state !== "closed") this.close(`${label} channel closed`);
        return;
      }
      try {
        dc.send(sealed);
      } catch (err) {
        this.log(err);
        this.close(`${label} channel error`);
      }
    });
    this.tx[label] = p.catch(() => {});
    return p;
  }

  sendCtrl(msg: CtrlMessage): Promise<void> {
    return this.send("ctrl", { json: msg });
  }

  sendGossip(frame: GossipFrame): Promise<void> {
    return this.send("chat", { json: frame });
  }

  bufferedAmount(label: ChannelLabel): number {
    return this.channels[label]?.bufferedAmount ?? 0;
  }

  /** Backpressure: resolves when the channel's buffer is below the high-water mark. */
  async drain(label: ChannelLabel): Promise<void> {
    const dc = this.channels[label];
    while (
      dc &&
      dc.readyState === "open" &&
      dc.bufferedAmount > HIGH_WATER &&
      this.state !== "closed"
    ) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        dc.addEventListener(
          "bufferedamountlow",
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  private setState(s: PeerState): void {
    if (this.state === s || this.state === "closed") return;
    this.state = s;
    this.events.state(this, s);
  }

  closeReason = "";

  close(reason = "closed"): void {
    if (this.state === "closed") return;
    this.closeReason = reason;
    if (reason === "leaving" && this.secure && this.channels.ctrl?.readyState === "open") {
      // Best effort: tell the other side right away instead of letting it time out.
      void this.sendCtrl({ t: "bye" });
    }
    this.state = "closed";
    for (const t of this.timers) clearInterval(t);
    for (const t of this.resendTimers) clearTimeout(t);
    clearTimeout(this.disconnectTimer);
    const pc = this.pc;
    // Let the bye flush before tearing the connection down.
    setTimeout(
      () => {
        for (const dc of Object.values(this.channels)) {
          dc.onclose = null;
          dc.close();
        }
        pc.close();
      },
      reason === "leaving" ? 100 : 0,
    );
    this.events.state(this, "closed");
  }

  private log(err: unknown): void {
    if (typeof console !== "undefined")
      console.debug(
        `[veil] peer ${this.remoteId.slice(0, 6)}:`,
        err instanceof Error ? err.message : err,
      );
  }
}
