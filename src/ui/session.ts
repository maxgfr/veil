/**
 * Everything a joined room needs, wired together for the UI: the mesh Room,
 * chat, files and media. Loaded lazily (it carries the crypto and transports),
 * so the home screen stays small.
 *
 * The UI subscribes to `tick`, bumped (at most once per frame) whenever
 * anything changes, and reads plain fields from here.
 */
import { signal } from "@preact/signals";
import { sha256 } from "../crypto/pq";
import { SAS_EMOJIS, type Sas } from "../crypto/sas";
import { Chat, type ChatMessage } from "../features/chat";
import {
  clearTemporaryFiles,
  Files,
  type Incoming,
  NO_SPACE,
  type Outgoing,
  pickSink,
  type Unfinished,
  UnreadableFile,
} from "../features/files";
import { detectE2ee, Media, rtcConfigFor, SCREEN_TRACK_CAP } from "../features/media";
import { Recorder, type RecorderSource, type RecordingUrls } from "../features/recorder";
import type { PeerState } from "../mesh/peer";
import type { AppMessage, MediaState } from "../mesh/protocol";
import { type LinkInfo, type Member, Room } from "../mesh/room";
import type { SignalConfig } from "../signal/mux";
import type { TransportStatus } from "../signal/types";
import { iceServers, type ScreenQuality, type Settings, saveSettings, settings } from "./settings";

export interface JoinParams {
  key: Uint8Array;
  passphrase: string;
  nick: string;
  settings: Settings;
  audio: boolean;
  video: boolean;
}

export interface MemberView {
  peerId: string;
  nick: string;
  self: boolean;
  media: MediaState;
  link: PeerState | null;
  rtt: number | null;
  relayed: boolean;
  verified: boolean;
  /** Verification failed: disconnected for the rest of the session. */
  blocked: boolean;
  speaking: boolean;
  e2ee: boolean;
}

export type FileView = { dir: "in"; file: Incoming } | { dir: "out"; file: Outgoing };

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "warn" | "error";
}

export type RecordingState = "idle" | "recording" | "stopping";

/** The files of a finished recording, with when it started (for their names). */
export interface RecordingFiles extends RecordingUrls {
  started: number;
  /** A download of one of its files was started: how it ended, the page never knows. */
  downloaded: boolean;
  /** The user has what they downloaded of it (they said so), or there is none to save. */
  saved: boolean;
}

/** Offers are sent again this long after a link comes up, once for several links. */
const REANNOUNCE_MS = 500;

const NO_MEDIA: MediaState = { audio: false, video: false, screen: false };

/** Alone this long with no link on the way, the room says what usually keeps people apart. */
export const STILL_ALONE_MS = 20_000;

const STILL_ALONE_HINT =
  "Still alone. Check that you both opened the same link, used the same passphrase (if any), and that this device's clock is right.";

export interface ConnectivityHint {
  text: string;
  /** Settings (STUN/TURN) can fix it. */
  settings: boolean;
}

export class RoomSession {
  readonly tick = signal(0);
  readonly manualCode = signal<{ code: string; kind: "offer" | "answer" } | null>(null);
  readonly toasts = signal<Toast[]>([]);
  readonly unread = signal(0);
  /** Files offered to us while the Files view was not on screen. */
  readonly pendingFiles = signal(0);
  readonly recording = signal<RecordingState>("idle");
  chatOpen = false;
  filesVisible = false;
  /** The message being written: closing the chat panel must not lose it. */
  draft = "";
  transports: TransportStatus[] = [];
  links: LinkInfo[] = [];
  readonly verified = new Set<string>();
  readonly mismatched = new Set<string>();
  /** Connection setup failed (no WebRTC, a STUN/TURN URL the browser refuses). */
  private setupHint: string | null = null;
  /** Genuine envelopes arrive stale: the clocks disagree. */
  private clockHint: string | null = null;
  /** Links keep dying before they are secured: usually NAT traversal. */
  private natHint: string | null = null;
  private stillAlone = false;
  private aloneTimer: ReturnType<typeof setTimeout> | undefined;
  readonly chat: Chat;
  readonly files: Files;
  readonly media: Media;
  readonly badge: string[];
  readonly badgeNames: string[];
  private pending = false;
  private toastId = 0;
  private failures = 0;
  private everConnected = false;
  private left = false;
  private recorder: Recorder | null = null;
  /** Finished recordings, kept until the user has one of their files and another recording starts. */
  private readonly finished = new Map<Recorder, RecordingFiles>();
  /** Members a direct link was asked for, to send them again a message that is not for everyone. */
  private readonly linkedForChat = new Set<string>();
  private reannounceTimer: ReturnType<typeof setTimeout> | undefined;
  /** Our camera (or screen) and microphone as one stream, kept stable for the recorder. */
  private readonly selfStream = new MediaStream();
  /** Who was recording at the last members update, to announce changes. */
  private recordingMembers = new Set<string>();

  private constructor(
    readonly room: Room,
    readonly params: JoinParams,
    badge: Sas,
  ) {
    this.badge = badge.emojis.slice(0, 3);
    this.badgeNames = badge.names.slice(0, 3);
    const send = (m: AppMessage) => room.send(m);
    this.chat = new Chat({
      peerId: room.peerId,
      send,
      sendTo: (id, m) => room.sendTo(id, m),
      onChange: () => this.changed(),
      // Someone we blocked never gets our key: a message is not for them.
      audience: () => [...room.members.keys()].filter((id) => !room.blocked.has(id)),
    });
    this.files = new Files({
      peerId: room.peerId,
      send,
      peer: (id) => room.peers.get(id),
      require: (id, on) => room.require(id, on),
      onChange: () => this.changed(),
    });
    this.media = new Media({
      peers: () => room.peers.values(),
      peer: (id) => room.peers.get(id),
      keys: room.keys,
      memberMedia: (id) => room.members.get(id)?.media,
      memberE2ee: (id) => room.members.get(id)?.e2ee ?? false,
      memberCaps: (id) => room.members.get(id)?.caps ?? [],
      screenQuality: () => settings.value.screenQuality,
      publish: (state) => room.setMedia(this.presence(state)),
      onChange: () => this.changed(),
      workerUrl: __E2EE_WORKER_URL__,
      // Read live: a device chosen in Settings during the call applies to the next capture.
      preferredDevices: () => ({
        audio: settings.value.audioDevice,
        video: settings.value.videoDevice,
      }),
      noiseReduction: () => settings.value.noiseReduction,
      noiseAssets: __NOISE_ASSETS__,
      onNoiseReductionFailed: () =>
        this.toast("Strong noise reduction couldn't start: using the standard one.", "warn"),
      onDeviceFallback: (kind) =>
        this.toast(
          `The selected ${kind === "audio" ? "microphone" : "camera"} is unavailable: using the system default.`,
          "warn",
        ),
    });
  }

  static async join(p: JoinParams): Promise<RoomSession> {
    void clearTemporaryFiles();
    const s = p.settings;
    const signal: SignalConfig = {
      nostr: { enabled: s.nostr.enabled, relays: s.nostr.relays },
      torrent: { enabled: s.torrent.enabled, trackers: s.torrent.trackers },
      manual: { enabled: s.manual.enabled },
    };
    const mode = detectE2ee();
    let session!: RoomSession;
    const room = await Room.create(
      {
        roomKey: p.key,
        ...(p.passphrase ? { passphrase: p.passphrase } : {}),
        nick: p.nick,
        signal,
        rtc: rtcConfigFor(mode, { iceServers: iceServers(s) }),
        e2ee: mode !== "none",
        caps: [SCREEN_TRACK_CAP],
      },
      {
        members: () => session?.onMembers(),
        links: (links) => session?.onLinks(links),
        transports: (t) => {
          if (!session) return;
          session.transports = t;
          session.changed();
        },
        app: (author, msg) => session?.onApp(author, msg),
        manualCode: (code, kind) => {
          if (session) session.manualCode.value = { code, kind };
        },
        linkUp: (peer) => {
          if (!session) return;
          session.files.onLinkUp(peer.remoteId);
          if (session.room.members.has(peer.remoteId)) {
            session.media.onLinkUp(peer);
            session.catchUp(peer.remoteId);
          }
        },
        linkDown: (id) => {
          session?.files.onLinkDown(id);
          session?.media.onLinkDown(id);
        },
        track: (peer, ev) => session?.media.onTrack(peer, ev),
        ctrl: (peer, msg) => session?.media.onCtrl(peer, msg),
        file: (peer, frame) => session?.files.onFrame(peer, frame),
        keys: () => session?.media.onKeys(),
        memberJoined: (id) => {
          session?.files.onMemberJoined(id);
          session?.catchUp(id);
        },
        memberLeft: (id, said) => {
          if (!session) return;
          session.files.onMemberLeft(id, said);
          // The room dropped the requirement with the member.
          session.linkedForChat.delete(id);
          session.chat.forget(id);
          session.verified.delete(id);
        },
        linkFailed: () => session?.onLinkFailed(),
        setupError: (err) => session?.onSetupError(err),
        clockSkew: (offset) => session?.onClockSkew(offset),
      },
    );
    const digest = sha256(room.secrets.sasSalt);
    const badge: Sas = { emojis: [], names: [] };
    for (const b of digest.subarray(0, 3)) {
      const e = SAS_EMOJIS[b & 63] as readonly [string, string];
      badge.emojis.push(e[0]);
      badge.names.push(e[1]);
    }
    session = new RoomSession(room, p, badge);
    await room.start();
    session.watchAlone();
    if (p.audio || p.video) {
      try {
        await session.media.start({
          audio: p.audio,
          video: p.video,
        });
      } catch (err) {
        session.toast(mediaError(err), "warn");
      }
    }
    return session;
  }

  get peerId(): string {
    return this.room.peerId;
  }

  /** Someone is new, or reachable again: what they missed meanwhile goes out once more. */
  private catchUp(peerId: string): void {
    if (this.room.blocked.has(peerId)) return;
    void this.resendChat(peerId);
    this.reannounceTimer ??= setTimeout(() => {
      this.reannounceTimer = undefined;
      void this.files.reannounce();
    }, REANNOUNCE_MS);
  }

  /** Without a direct link to them, asks for one: `catchUp` runs again once it is up. */
  private async resendChat(peerId: string): Promise<void> {
    const done = await this.chat.resendTo(peerId);
    if (this.left || !this.room.members.has(peerId)) return;
    if (done) {
      if (this.linkedForChat.delete(peerId)) this.room.require(peerId, false);
    } else if (!this.linkedForChat.has(peerId)) {
      this.linkedForChat.add(peerId);
      this.room.require(peerId);
    }
  }

  /** Coalesces change notifications into one render per frame. */
  changed(): void {
    if (this.pending) return;
    this.pending = true;
    const flush = () => {
      this.pending = false;
      this.tick.value++;
    };
    if (typeof requestAnimationFrame === "function" && document.visibilityState === "visible")
      requestAnimationFrame(flush);
    else setTimeout(flush, 16);
  }

  toast(text: string, tone: Toast["tone"] = "info"): void {
    const id = ++this.toastId;
    this.toasts.value = [...this.toasts.value, { id, text, tone }].slice(-3);
    setTimeout(
      () => {
        this.toasts.value = this.toasts.value.filter((t) => t.id !== id);
      },
      tone === "info" ? 3500 : 6000,
    );
  }

  private onMembers(): void {
    // Media is attached once we know the member (its E2EE capability comes with its presence).
    for (const peer of this.room.peers.values())
      if (peer.ready && this.room.members.has(peer.remoteId)) this.media.onLinkUp(peer);
    // Capabilities and screen stream ids come with presence: screen senders and routing follow.
    this.media.onMembers();
    const recording = new Set<string>();
    for (const m of this.room.members.values()) if (m.media?.recording) recording.add(m.peerId);
    for (const id of recording)
      if (!this.recordingMembers.has(id)) this.toast(`${this.nickOf(id)} started recording`);
    for (const id of this.recordingMembers)
      if (!recording.has(id)) this.toast(`${this.nickOf(id)} stopped recording`);
    this.recordingMembers = recording;
    this.watchAlone();
    this.changed();
  }

  private onLinks(links: LinkInfo[]): void {
    const before = new Map(this.links.map((l) => [l.peerId, l.state]));
    this.links = links;
    for (const l of links) {
      if (l.state !== "connected" || before.get(l.peerId) === "connected") continue;
      // A link came up: whatever kept us apart does not anymore.
      this.everConnected = true;
      this.failures = 0;
      this.setupHint = this.clockHint = this.natHint = null;
    }
    this.watchAlone();
    this.changed();
  }

  /** A link died before ever becoming secure, for a network reason: NAT traversal, usually. */
  private onLinkFailed(): void {
    if (++this.failures < 2) return;
    this.natHint = this.params.settings.turn
      ? "The TURN server did not help: check its URL and credentials in Settings."
      : this.everConnected
        ? "Some members could not be reached directly. A TURN server (Settings) can relay those connections."
        : "Direct connection impossible from this network. Add a TURN server in Settings to relay the connection.";
    this.changed();
  }

  private onSetupError(err: unknown): void {
    const why = (err instanceof Error ? err.message : String(err)).replace(/\.$/, "");
    this.setupHint = `Connection setup failed: ${why}. Check STUN/TURN in Settings.`;
    this.changed();
  }

  private onClockSkew(offsetMs: number): void {
    // Linked to someone already: the stale envelopes are more likely another member's clock.
    if (this.links.some((l) => l.state === "connected")) return;
    const minutes = Math.max(1, Math.round(Math.abs(offsetMs) / 60_000));
    // Either clock may be the wrong one: say so.
    this.clockHint = `This device's clock and another member's are about ${minutes} min apart. Set both to automatic time.`;
    this.changed();
  }

  /** Alone, with no link on the way: after a while, say what usually keeps two people apart. */
  private watchAlone(): void {
    if (this.links.length > 0 || this.room.members.size > 0 || this.left) {
      clearTimeout(this.aloneTimer);
      this.aloneTimer = undefined;
      this.stillAlone = false;
      return;
    }
    if (this.aloneTimer !== undefined || this.stillAlone) return;
    this.aloneTimer = setTimeout(() => {
      this.aloneTimer = undefined;
      this.stillAlone = true;
      this.changed();
    }, STILL_ALONE_MS);
  }

  /** What to tell the user about connecting, the most useful first. */
  get connectivityHint(): ConnectivityHint | null {
    if (this.setupHint) return { text: this.setupHint, settings: true };
    if (this.clockHint) return { text: this.clockHint, settings: false };
    if (this.natHint) return { text: this.natHint, settings: true };
    // Only while the relays answer: otherwise the status already says what is wrong.
    if (this.stillAlone && this.transports.some((t) => t.state === "online"))
      return { text: STILL_ALONE_HINT, settings: false };
    return null;
  }

  private onApp(author: string, msg: AppMessage): void {
    if (msg.type === "file-offer") {
      // Offers are re-announced to latecomers: show each file once.
      const known = this.files.incoming.has(msg.id);
      this.files.onApp(author, msg);
      if (!known) {
        this.chat.addFileEntry(author, msg.id, false);
        if (!this.filesVisible) {
          this.pendingFiles.value++;
          const name = this.files.incoming.get(msg.id)?.pub.name ?? "a file";
          this.toast(`${this.nickOf(author)} wants to send you ${name}`);
        }
      }
    } else if (msg.type === "file-cancel") {
      this.files.onApp(author, msg);
    } else {
      const before = this.chat.messages.length;
      this.chat.onApp(author, msg);
      if (msg.type === "chat" && this.chat.messages.length > before && !this.chatOpen)
        this.unread.value++;
    }
  }

  // ── views ─────────────────────────────────────────────────────────────────

  members(): MemberView[] {
    const linkOf = new Map(this.links.map((l) => [l.peerId, l]));
    const now = Date.now();
    const out: MemberView[] = [
      {
        peerId: this.peerId,
        nick: this.params.nick || "You",
        self: true,
        media: this.presence(this.media.state()),
        link: null,
        rtt: null,
        relayed: false,
        verified: true,
        blocked: false,
        speaking: this.media.micOn && this.media.localLevel > 0.06,
        e2ee: this.media.e2ee,
      },
    ];
    const list: Member[] = [...this.room.members.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    for (const m of list) {
      const l = linkOf.get(m.peerId);
      const r = this.media.remote.get(m.peerId);
      out.push({
        peerId: m.peerId,
        nick: m.nick,
        self: false,
        media: m.media ?? NO_MEDIA,
        link: l?.state ?? null,
        rtt: l?.rtt ?? null,
        relayed: l?.relayed ?? false,
        verified: this.verified.has(m.peerId),
        blocked: this.room.blocked.has(m.peerId),
        speaking: !!r && now - r.lastSpoke < 600,
        e2ee: m.e2ee,
      });
    }
    return out;
  }

  nickOf(peerId: string): string {
    if (peerId === this.peerId) return this.params.nick || "You";
    return this.room.members.get(peerId)?.nick ?? "Someone who left";
  }

  fileView(id: string): FileView | null {
    const out = this.files.outgoing.get(id);
    if (out) return { dir: "out", file: out.pub };
    const inc = this.files.incoming.get(id);
    return inc ? { dir: "in", file: inc.pub } : null;
  }

  messages(): readonly ChatMessage[] {
    return this.chat.messages;
  }

  /** Media is end-to-end encrypted with everyone we are sending to or receiving from. */
  mediaE2ee(): boolean {
    return this.media.allE2ee();
  }

  // ── actions ───────────────────────────────────────────────────────────────

  async sendText(text: string): Promise<void> {
    await this.chat.sendText(text);
  }

  async offerFiles(list: Iterable<File>): Promise<void> {
    for (const f of list) {
      try {
        const out = await this.files.offer(f);
        this.chat.addFileEntry(this.peerId, out.id, true);
      } catch (err) {
        if (!(err instanceof UnreadableFile)) throw err;
        this.toast(`Can't read ${f.name}. To send a folder, compress it first.`, "error");
      }
    }
  }

  /** Must run inside the click handler: the save picker needs a user gesture. */
  async acceptFile(id: string): Promise<void> {
    const inc = this.files.incoming.get(id)?.pub;
    if (!inc) return;
    try {
      const sink = await pickSink(inc);
      if (sink) this.files.accept(id, sink);
    } catch (err) {
      console.warn("no room for the file", err);
      this.toast(NO_SPACE, "error");
    }
  }

  setFilesVisible(visible: boolean): void {
    this.filesVisible = visible;
    if (visible) this.pendingFiles.value = 0;
  }

  /** Every file offered in the room, newest first (ours and others'). */
  fileEntries(): { fileId: string; author: string; ts: number; mine: boolean }[] {
    const out: { fileId: string; author: string; ts: number; mine: boolean }[] = [];
    for (const m of this.chat.messages)
      if (m.fileId) out.push({ fileId: m.fileId, author: m.author, ts: m.ts, mine: m.mine });
    return out.reverse();
  }

  setChatOpen(open: boolean): void {
    this.chatOpen = open;
    if (open) this.unread.value = 0;
  }

  async sas(peerId: string): Promise<Sas | null> {
    return this.room.sas(peerId);
  }

  markVerified(peerId: string, ok: boolean): void {
    if (ok) {
      this.verified.add(peerId);
      this.mismatched.delete(peerId);
    } else {
      this.verified.delete(peerId);
      this.mismatched.add(peerId);
      this.room.block(peerId);
      this.toast("Verification failed: disconnected from that member.", "error");
    }
    this.changed();
  }

  private mediaQueue: Promise<void> = Promise.resolve();

  /** Media operations run one at a time: a second click never races a pending getUserMedia. */
  private queueMedia(op: () => Promise<void>): Promise<void> {
    const run = this.mediaQueue.then(op).catch((err) => {
      if (err instanceof DOMException && err.name === "NotAllowedError" && this.media.active)
        return;
      this.toast(mediaError(err), "warn");
    });
    this.mediaQueue = run;
    return run;
  }

  toggleMic(): Promise<void> {
    return this.queueMedia(async () => {
      if (!this.media.active) await this.media.start({ audio: true, video: false });
      else await this.media.setMic(!this.media.micOn);
    });
  }

  toggleCam(): Promise<void> {
    return this.queueMedia(async () => {
      if (!this.media.active) await this.media.start({ audio: false, video: true });
      else await this.media.setCam(!this.media.camOn);
    });
  }

  toggleScreen(): Promise<void> {
    return this.queueMedia(async () => {
      if (!this.media.active) await this.media.start({ audio: false, video: false });
      try {
        await this.media.setScreen(!this.media.screenOn);
      } catch (err) {
        // Cancelling the browser's screen picker is not an error.
        if (err instanceof DOMException && err.name === "NotAllowedError") return;
        throw err;
      }
    });
  }

  /** Saves the screen-share quality and applies it now if we are sharing. */
  setScreenQuality(q: ScreenQuality): Promise<void> {
    saveSettings({ ...settings.value, screenQuality: q });
    return this.queueMedia(() => this.media.setScreenQuality(q));
  }

  /** Saves strong noise reduction on or off and reopens the microphone with it, if in use. */
  setNoiseReduction(on: boolean): Promise<void> {
    saveSettings({ ...settings.value, noiseReduction: on });
    return this.queueMedia(() => this.media.switchDevice("audio"));
  }

  /** Saves the chosen microphone or camera and switches to it now if it is in use. */
  selectDevice(kind: "audio" | "video", deviceId: string): Promise<void> {
    saveSettings({
      ...settings.value,
      [kind === "audio" ? "audioDevice" : "videoDevice"]: deviceId,
    });
    return this.queueMedia(() => this.media.switchDevice(kind));
  }

  private get isRecording(): boolean {
    return this.recording.value === "recording";
  }

  /** Records the call on this device: everyone is told through our presence. */
  async startRecording(): Promise<void> {
    if (this.recording.value !== "idle") return;
    // Recordings already saved can go. One that was not is kept: its sheet may have been closed by mistake.
    for (const [old, files] of this.finished) {
      if (!files.saved) continue;
      old.dispose();
      this.finished.delete(old);
    }
    const recorder = new Recorder({
      sources: () => this.recorderSources(),
      sink: (meta) => pickSink(meta, { preferPicker: false }),
      onWriteError: () =>
        this.toast("The recording can't be written any more: this device may be full.", "error"),
    });
    this.recorder = recorder;
    this.recording.value = "recording";
    try {
      await recorder.start();
    } catch (err) {
      console.warn("recording failed to start", err);
      recorder.dispose();
      this.recorder = null;
      this.recording.value = "idle";
      this.toast("Could not start recording.", "warn");
    }
    this.publishRecording();
  }

  /**
   * Stops recording and returns its files, or null if nothing was recording.
   * A call while already stopping waits for the same files.
   */
  async stopRecording(): Promise<RecordingFiles | null> {
    const recorder = this.recorder;
    if (!recorder || this.recording.value === "idle") return null;
    if (this.recording.value === "recording") {
      this.recording.value = "stopping";
      this.publishRecording();
    }
    const urls = await recorder.stop();
    let files = this.finished.get(recorder);
    if (!files) {
      files = {
        ...urls,
        started: recorder.started,
        downloaded: false,
        saved: !urls.video && !urls.audio,
      };
      this.finished.set(recorder, files);
    }
    this.recording.value = "idle";
    this.changed();
    return files;
  }

  /** The finished recordings the user may have no file of, oldest first. */
  unsavedRecordings(): RecordingFiles[] {
    return [...this.finished.values()].filter((f) => !f.saved);
  }

  markRecordingDownloaded(files: RecordingFiles): void {
    files.downloaded = true;
    // Of another part, after the user said that they have the first: it is asked about too.
    files.saved = false;
    this.changed();
  }

  markRecordingSaved(files: RecordingFiles): void {
    files.saved = true;
    this.changed();
  }

  /** What leaving now would cut short or throw away. */
  unfinished(): Unfinished & { recording: boolean } {
    return {
      ...this.files.unfinished(),
      recording: this.recording.value !== "idle" || this.unsavedRecordings().length > 0,
    };
  }

  private presence(state: MediaState): MediaState {
    return { ...state, recording: this.isRecording };
  }

  /** Publishes our recording state. */
  private publishRecording(): void {
    this.room.setMedia(this.presence(this.media.state()));
    this.changed();
  }

  /** Us first, then everyone whose media we receive, then any screen share. */
  private recorderSources(): RecorderSource[] {
    const want = [
      ...this.media.preview.getVideoTracks(),
      ...(this.media.micOn && this.media.audioTrack ? [this.media.audioTrack] : []),
    ];
    for (const t of this.selfStream.getTracks())
      if (!want.includes(t)) this.selfStream.removeTrack(t);
    const have = this.selfStream.getTracks();
    for (const t of want) if (!have.includes(t)) this.selfStream.addTrack(t);
    const out: RecorderSource[] = [
      { id: this.peerId, nick: this.nickOf(this.peerId), stream: this.selfStream },
    ];
    for (const r of this.media.remote.values())
      out.push({ id: r.peerId, nick: this.nickOf(r.peerId), stream: r.stream });
    // Screen ids differ from camera ids: the recorder keys its videos by id.
    if (this.media.screenOn)
      out.push({
        id: `${this.peerId}:screen`,
        nick: this.nickOf(this.peerId),
        stream: this.media.screenStream,
        kind: "screen",
      });
    for (const r of this.media.remote.values())
      if (r.screen)
        out.push({
          id: `${r.peerId}:screen`,
          nick: this.nickOf(r.peerId),
          stream: r.screen,
          kind: "screen",
        });
    return out;
  }

  hangUp(): void {
    void this.queueMedia(async () => this.media.stop());
  }

  createManualOffer(): void {
    this.manualCode.value = null;
    this.room.createManualOffer();
  }

  ingestManual(code: string): boolean {
    return this.room.ingestManual(code);
  }

  async leave(): Promise<void> {
    if (this.left) return;
    this.left = true;
    clearTimeout(this.aloneTimer);
    clearTimeout(this.reannounceTimer);
    if (this.recorder) {
      await this.recorder.stop();
      this.recorder.dispose();
      this.recorder = null;
      this.recording.value = "idle";
    }
    for (const old of this.finished.keys()) old.dispose();
    this.finished.clear();
    this.media.dispose();
    this.files.dispose();
    this.chat.dispose();
    await this.room.leave();
  }
}

export function mediaError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError")
    return "Camera or microphone access was denied. Allow it in your browser settings.";
  if (name === "NotFoundError" || name === "OverconstrainedError")
    return "No camera or microphone found.";
  if (name === "NotReadableError") return "Your camera or microphone is in use by another app.";
  return "Could not start camera or microphone.";
}
