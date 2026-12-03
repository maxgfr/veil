/**
 * Manual transport: no network at all. The sealed envelope (SDP already
 * minimized and deflate-compressed by the envelope layer, then encrypted) is
 * shown as a QR code / text that the other person scans or pastes, and their
 * answer comes back the same way. Works offline on a LAN, or when you do not
 * want any relay or tracker to even see a topic.
 */
import type { SignalTransport, TransportHandlers, TransportStatus } from "./types";

export const MANUAL_PREFIX = "veil2:";
/** Prefix of one part of a code shown as a sequence of QR codes. */
export const PART_PREFIX = "veil2p:";
/**
 * Characters per QR part. A post-quantum signed envelope is about 15 KB of
 * text, far beyond one QR code (under 3 KB), so the QR view cycles through
 * parts of this size, each small enough for any phone camera to read.
 */
export const PART_CHARS = 1000;

export function encodeManual(wire: string): string {
  return MANUAL_PREFIX + wire;
}

/** Accepts the code with arbitrary whitespace or line breaks (QR scanners, chat apps). */
export function decodeManual(code: string): string | null {
  const s = code.replace(/\s+/g, "");
  if (!s.startsWith(MANUAL_PREFIX)) return null;
  const wire = s.slice(MANUAL_PREFIX.length);
  return /^[0-9a-f]{20}\.[A-Za-z0-9_-]+$/.test(wire) ? wire : null;
}

/** Splits a code into QR-sized parts: `veil2p:<id>:<index>/<count>:<chunk>`. */
export function splitManual(code: string, size = PART_CHARS): string[] {
  const count = Math.max(1, Math.ceil(code.length / size));
  // The code's tail is random (ciphertext): it tells the parts of two codes apart.
  const id = code.slice(-8);
  return Array.from(
    { length: count },
    (_, i) => `${PART_PREFIX}${id}:${i + 1}/${count}:${code.slice(i * size, (i + 1) * size)}`,
  );
}

/**
 * Collects scanned QR parts, in any order and with repeats, until a whole code
 * is there. A full code scanned or pasted at once is returned as is.
 */
export class ManualParts {
  private id = "";
  private parts: string[] = [];

  /** The whole code once complete, else null. */
  add(text: string): string | null {
    const s = text.trim();
    if (!s.startsWith(PART_PREFIX)) return s;
    const m = /^veil2p:([A-Za-z0-9_-]{1,8}):(\d{1,3})\/(\d{1,3}):(.*)$/s.exec(s);
    if (!m) return null;
    const [, id = "", i, n, chunk = ""] = m;
    const index = Number(i) - 1;
    const count = Number(n);
    if (count < 1 || index < 0 || index >= count) return null;
    if (id !== this.id || this.parts.length !== count) {
      this.id = id;
      this.parts = new Array<string>(count).fill("");
    }
    this.parts[index] = chunk;
    return this.parts.every((p) => p !== "") ? this.parts.join("") : null;
  }

  /** Parts read so far, out of how many (0/0 before the first). */
  progress(): { have: number; total: number } {
    return { have: this.parts.filter((p) => p !== "").length, total: this.parts.length };
  }
}

export class ManualTransport implements SignalTransport {
  readonly name = "manual" as const;
  private readonly topics = new Map<string, Uint8Array>();

  constructor(
    private readonly handlers: TransportHandlers,
    /** Called with a code to display; `to` is the intended recipient when known. */
    private readonly onOutgoing: (code: string, to?: string) => void,
  ) {
    this.handlers.onStatus(this.status());
  }

  join(topic: Uint8Array): void {
    this.topics.set(Array.from(topic.subarray(0, 8)).join(","), topic);
  }

  leave(topic: Uint8Array): void {
    this.topics.delete(Array.from(topic.subarray(0, 8)).join(","));
  }

  send(_topic: Uint8Array, wire: string, to?: string): void {
    this.onOutgoing(encodeManual(wire), to);
  }

  /** Feeds a pasted/scanned code in. The envelope is bound to its day's topic, so try each. */
  ingest(code: string): boolean {
    const wire = decodeManual(code);
    if (!wire) return false;
    for (const topic of this.topics.values()) this.handlers.onEnvelope(wire, topic);
    return true;
  }

  status(): TransportStatus {
    return { name: this.name, state: "online", endpoints: [] };
  }

  close(): void {
    this.topics.clear();
  }
}
