/**
 * Chat state: messages, delivery receipts and typing indicators. Text is only
 * ever rendered as text nodes (never as HTML) by the UI.
 */
import { randomBytes, toB64u } from "../crypto/bytes";
import { type AppMessage, MAX_CHAT_LENGTH } from "../mesh/protocol";

export interface ChatMessage {
  id: string;
  author: string;
  text: string;
  ts: number;
  mine: boolean;
  /** Members who confirmed receipt (only tracked for our own messages). */
  delivered: Set<string>;
  /** Who it is for: the members in the room when we sent it, or the first to come if nobody was. */
  to: Set<string>;
  /** Set when the message announces a file. */
  fileId?: string;
}

export interface ChatDeps {
  peerId: string;
  send(msg: AppMessage): Promise<void>;
  /** Sends to one member alone, over a direct link. False, and nothing sent, without such a link. */
  sendTo?(peerId: string, msg: AppMessage): Promise<boolean>;
  onChange(): void;
  /** The members in the room now. */
  audience?(): Iterable<string>;
  now?: () => number;
}

const TYPING_TTL_MS = 5000;
const TYPING_THROTTLE_MS = 2500;
const RECEIPT_BATCH_MS = 800;
const MAX_HISTORY = 5000;
/** A pasted text goes out as at most this many messages; beyond, it belongs in a file. */
export const MAX_PARTS = 10;
/** How often an unconfirmed message is sent again to the same member. */
const RESEND_TRIES = 4;

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;

/**
 * Cuts a text into messages the protocol takes, losing nothing: after a line break if there is one
 * in the second half, else after a space, else anywhere but inside an emoji.
 */
export function splitText(text: string, max = MAX_CHAT_LENGTH): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    let cut = head.lastIndexOf("\n") + 1;
    if (cut <= max / 2) cut = head.lastIndexOf(" ") + 1;
    if (cut <= max / 2) cut = isHighSurrogate(head.charCodeAt(max - 1)) ? max - 1 : max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

export function newMessageId(): string {
  return toB64u(randomBytes(12));
}

const chatMessage = (m: ChatMessage): AppMessage => ({
  type: "chat",
  id: m.id,
  text: m.text,
  ts: m.ts,
});

export class Chat {
  readonly messages: ChatMessage[] = [];
  private readonly ids = new Set<string>();
  readonly typing = new Map<string, number>();
  private pendingReceipts: string[] = [];
  private receiptTimer: ReturnType<typeof setTimeout> | undefined;
  /** Times each message was sent again, per member. */
  private readonly resent = new Map<string, Map<string, number>>();
  private lastTypingSent = 0;
  private typingOn = false;
  private readonly now: () => number;

  constructor(private readonly d: ChatDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Returns the message (the first one, for a text longer than the protocol takes), or null if empty. */
  async sendText(raw: string): Promise<ChatMessage | null> {
    const text = raw.trimEnd();
    if (!text.trim()) return null;
    const ts = this.now();
    // One millisecond apart: the parts stay in order whichever arrives first.
    const parts = splitText(text).map(
      (part, i): ChatMessage => ({
        id: newMessageId(),
        author: this.d.peerId,
        text: part,
        ts: ts + i,
        mine: true,
        delivered: new Set(),
        to: new Set(this.d.audience?.()),
      }),
    );
    for (const msg of parts) this.push(msg);
    this.typingOn = false;
    for (const msg of parts) await this.transmit(msg);
    return parts[0] ?? null;
  }

  private transmit(m: ChatMessage): Promise<void> {
    return this.d.send(chatMessage(m));
  }

  /**
   * A member arrived, or a link to them came back: sends again what they were here for and never
   * confirmed (the network dropped), and what we wrote before anyone was in the room. It goes to
   * them alone, or to the whole room when everyone in it was here for the message: someone who
   * came later must not receive what was said before.
   *
   * False when a message is still due and only a direct link to them can carry it.
   */
  async resendTo(peerId: string): Promise<boolean> {
    const due = this.messages.filter((m) => {
      if (!m.mine || m.fileId || m.delivered.has(peerId)) return false;
      return m.to.size > 0 ? m.to.has(peerId) : m.delivered.size === 0;
    });
    // Written alone in the room: it is for those who came first, and for nobody after them.
    for (const m of due)
      if (m.to.size === 0) m.to = new Set([...(this.d.audience?.() ?? []), peerId]);
    for (const m of due) {
      const tries = this.resent.get(m.id) ?? new Map<string, number>();
      const n = tries.get(peerId) ?? 0;
      if (n >= RESEND_TRIES || m.delivered.has(peerId)) continue;
      if (!(await this.d.sendTo?.(peerId, chatMessage(m)))) {
        // Read now: someone may have come in since the last message.
        const here = [...(this.d.audience?.() ?? [])];
        if (!here.every((id) => m.to.has(id))) return false;
        await this.transmit(m);
      }
      this.resent.set(m.id, tries.set(peerId, n + 1));
    }
    return true;
  }

  /** Records a local system-ish entry (e.g. a file we offered). */
  addFileEntry(author: string, fileId: string, mine: boolean, ts = this.now()): void {
    this.push({
      id: `file-${fileId}`,
      author,
      text: "",
      ts,
      mine,
      delivered: new Set(),
      to: new Set(),
      fileId,
    });
  }

  setTyping(on: boolean): void {
    const now = this.now();
    if (on && this.typingOn && now - this.lastTypingSent < TYPING_THROTTLE_MS) return;
    if (!on && !this.typingOn) return;
    this.typingOn = on;
    this.lastTypingSent = now;
    void this.d.send({ type: "typing", on });
  }

  onApp(author: string, msg: AppMessage): void {
    switch (msg.type) {
      case "chat": {
        if (this.ids.has(msg.id)) {
          // Sent again, so our receipt got lost: confirm again.
          this.queueReceipt(msg.id);
          return;
        }
        // Clamp a remote clock that is far off, so ordering stays sane.
        const now = this.now();
        const ts = Math.abs(msg.ts - now) > 5 * 60_000 ? now : msg.ts;
        this.typing.delete(author);
        this.push({
          id: msg.id,
          author,
          text: msg.text,
          ts,
          mine: false,
          delivered: new Set(),
          to: new Set(),
        });
        this.queueReceipt(msg.id);
        return;
      }
      case "receipt": {
        let changed = false;
        for (const id of msg.ids) {
          const m = this.byId(id);
          if (m?.mine && !m.delivered.has(author)) {
            m.delivered.add(author);
            changed = true;
          }
        }
        if (changed) this.d.onChange();
        return;
      }
      case "typing":
        if (msg.on) this.typing.set(author, this.now() + TYPING_TTL_MS);
        else this.typing.delete(author);
        this.d.onChange();
        return;
      default:
        return;
    }
  }

  /** Members currently typing (expired entries are pruned). */
  typingNow(): string[] {
    const now = this.now();
    const out: string[] = [];
    for (const [id, until] of this.typing) {
      if (until < now) this.typing.delete(id);
      else out.push(id);
    }
    return out;
  }

  forget(author: string): void {
    if (this.typing.delete(author)) this.d.onChange();
  }

  private byId(id: string): ChatMessage | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--)
      if (this.messages[i]?.id === id) return this.messages[i];
    return undefined;
  }

  private push(m: ChatMessage): void {
    this.ids.add(m.id);
    // Keep chronological order even if a message arrives late.
    let i = this.messages.length;
    while (i > 0 && (this.messages[i - 1] as ChatMessage).ts > m.ts) i--;
    this.messages.splice(i, 0, m);
    if (this.messages.length > MAX_HISTORY) {
      // A file is only within reach from its entry: it may not be saved yet.
      const [dropped] = this.messages.splice(
        Math.max(
          0,
          this.messages.findIndex((x) => !x.fileId),
        ),
        1,
      );
      if (dropped) {
        this.ids.delete(dropped.id);
        this.resent.delete(dropped.id);
      }
    }
    this.d.onChange();
  }

  private queueReceipt(id: string): void {
    if (this.pendingReceipts.includes(id)) return;
    this.pendingReceipts.push(id);
    if (this.receiptTimer) return;
    this.receiptTimer = setTimeout(() => {
      this.receiptTimer = undefined;
      const ids = this.pendingReceipts.splice(0, 256);
      if (ids.length) void this.d.send({ type: "receipt", ids });
      if (this.pendingReceipts.length) this.queueReceipt(this.pendingReceipts.pop() as string);
    }, RECEIPT_BATCH_MS);
  }

  dispose(): void {
    clearTimeout(this.receiptTimer);
  }
}
