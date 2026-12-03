/**
 * Media end-to-end encryption, run inside an Encoded Transform worker
 * (RTCRtpScriptTransform on Safari/Firefox/Chrome, or Chromium's
 * createEncodedStreams piped in here).
 *
 * Each encoded frame is encrypted with the sender's current media key
 * (derived from its sender key) using pqbox's AEAD (XChaCha20-Poly1305, a
 * random 192-bit nonce per frame):
 *
 *   frame = header (clear) | pqbox ciphertext (header, nonce, data, tag) | keyId (4)
 *
 * The first bytes of each frame stay in the clear so the packetizer still
 * works (VP8: 10 bytes on key frames, 3 otherwise; Opus: 1 byte); they are
 * authenticated as AAD. A frame that does not decrypt is dropped: nothing
 * unencrypted is ever played.
 */
import { AEAD_OVERHEAD, decrypt, encrypt } from "../crypto/pq";

export const TRAILER_BYTES = 4;

export type FrameKind = "audio" | "video";

/** Unencrypted prefix length for a frame. */
export function clearBytes(kind: FrameKind, isKeyFrame: boolean): number {
  if (kind === "audio") return 1;
  return isKeyFrame ? 10 : 3;
}

export function encryptFrame(
  data: ArrayBuffer,
  clear: number,
  key: Uint8Array,
  keyId: number,
): ArrayBuffer {
  const src = new Uint8Array(data);
  const n = Math.min(clear, src.length);
  const header = src.subarray(0, n);
  const ct = encrypt(key, src.subarray(n), header);
  const out = new Uint8Array(n + ct.length + TRAILER_BYTES);
  out.set(header, 0);
  out.set(ct, n);
  new DataView(out.buffer).setUint32(out.length - 4, keyId >>> 0);
  return out.buffer;
}

/** Returns the plaintext frame, or null if it cannot be authenticated. */
export function decryptFrame(
  data: ArrayBuffer,
  clear: number,
  lookup: (keyId: number) => Uint8Array | undefined,
): ArrayBuffer | null {
  const src = new Uint8Array(data);
  if (src.length < TRAILER_BYTES + AEAD_OVERHEAD) return null;
  const n = Math.min(clear, src.length - TRAILER_BYTES - AEAD_OVERHEAD);
  const keyId = new DataView(src.buffer, src.byteOffset, src.byteLength).getUint32(src.length - 4);
  const key = lookup(keyId);
  if (!key) return null;
  const header = src.subarray(0, n);
  try {
    const pt = decrypt(key, src.subarray(n, src.length - TRAILER_BYTES), header);
    const out = new Uint8Array(n + pt.length);
    out.set(header, 0);
    out.set(pt, n);
    return out.buffer;
  } catch {
    return null;
  }
}

// ── worker runtime ──────────────────────────────────────────────────────────

export type WorkerMessage =
  | { type: "send-key"; keyId: number; raw: ArrayBuffer }
  | { type: "recv-keys"; author: string; keys: { keyId: number; raw: ArrayBuffer }[] }
  | { type: "forget"; author: string }
  | {
      type: "stream";
      op: "encrypt" | "decrypt";
      author: string;
      kind: FrameKind;
      readable: ReadableStream;
      writable: WritableStream;
    };

export interface TransformOptions {
  op: "encrypt" | "decrypt";
  author: string;
  kind: FrameKind;
}

interface EncodedFrame {
  data: ArrayBuffer;
  type?: "key" | "delta" | "empty";
}

function startWorker(scope: {
  postMessage(m: unknown): void;
  onmessage: ((e: MessageEvent<WorkerMessage>) => void) | null;
  onrtctransform?: ((e: { transformer: RTCRtpScriptTransformerLike }) => void) | null;
}): void {
  let send: { keyId: number; key: Uint8Array } | null = null;
  const recv = new Map<string, Map<number, Uint8Array>>();
  const stats = { encrypted: 0, decrypted: 0, dropped: 0 };

  const transform = (o: TransformOptions) =>
    new TransformStream<EncodedFrame, EncodedFrame>({
      transform(frame, controller) {
        const kind: FrameKind = frame.type === undefined ? "audio" : "video";
        if (frame.data.byteLength === 0) {
          controller.enqueue(frame);
          return;
        }
        const clear = clearBytes(kind, frame.type === "key");
        if (o.op === "encrypt") {
          if (!send) {
            stats.dropped++;
            return;
          }
          frame.data = encryptFrame(frame.data, clear, send.key, send.keyId);
          stats.encrypted++;
          controller.enqueue(frame);
        } else {
          const keys = recv.get(o.author);
          const out = decryptFrame(frame.data, clear, (id) => keys?.get(id));
          if (!out) {
            stats.dropped++;
            return;
          }
          frame.data = out;
          stats.decrypted++;
          controller.enqueue(frame);
        }
      },
    });

  const pipe = (readable: ReadableStream, writable: WritableStream, o: TransformOptions) => {
    readable
      .pipeThrough(transform(o))
      .pipeTo(writable)
      .catch(() => {});
  };

  scope.onrtctransform = (e) => {
    const t = e.transformer;
    pipe(t.readable, t.writable, t.options as TransformOptions);
  };

  scope.onmessage = (e) => {
    const m = e.data;
    if (m.type === "send-key") send = { keyId: m.keyId, key: new Uint8Array(m.raw) };
    else if (m.type === "recv-keys") {
      const map = new Map<number, Uint8Array>();
      for (const k of m.keys) map.set(k.keyId, new Uint8Array(k.raw));
      recv.set(m.author, map);
    } else if (m.type === "forget") recv.delete(m.author);
    else if (m.type === "stream")
      pipe(m.readable, m.writable, { op: m.op, author: m.author, kind: m.kind });
  };

  setInterval(() => scope.postMessage({ type: "stats", ...stats }), 1000);
}

interface RTCRtpScriptTransformerLike {
  readable: ReadableStream;
  writable: WritableStream;
  options: unknown;
}

declare const WorkerGlobalScope: unknown;
if (typeof WorkerGlobalScope !== "undefined" && typeof window === "undefined") {
  startWorker(self as unknown as Parameters<typeof startWorker>[0]);
}
