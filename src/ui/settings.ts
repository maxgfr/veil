/**
 * Preferences, persisted in localStorage. Only preferences live here
 * (nickname, transports, relays, STUN/TURN, language, built-in AI): never a room key, a message or
 * a file. Every read is defensive: storage may be unavailable or corrupted.
 *
 * The old address, on maxgfr.github.io, shared its localStorage with other sites, so the one
 * secret, a TURN password, is kept out of it in clear: it is stored sealed (secrets.ts) under
 * its own key.
 */
import { signal } from "@preact/signals";
import { DEFAULT_RELAYS, DEFAULT_TRACKERS } from "../signal/defaults";
import { type Sealer, sealerFor } from "./secrets";

export { DEFAULT_RELAYS, DEFAULT_TRACKERS };
export const DEFAULT_STUN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];

export interface TurnServer {
  urls: string;
  username: string;
  credential: string;
}

export interface AiSettings {
  /** Translate chat messages into the user's language as they arrive. */
  translateChat: boolean;
}

/** How a screen share is captured: sharp text at a low frame rate, or smooth motion. */
export type ScreenQuality = "detail" | "motion";
/** How the call stage is laid out on this device. */
export type Layout = "auto" | "grid" | "spotlight";
/**
 * How a video sits in its tile, as its CSS object-fit: whole with bars
 * (contain), cropped to fill (cover), or stretched to fill (fill).
 */
export type VideoFit = "contain" | "cover" | "fill";

export interface Settings {
  nick: string;
  nostr: { enabled: boolean; relays: string[] };
  torrent: { enabled: boolean; trackers: string[] };
  manual: { enabled: boolean };
  stun: string[];
  turn: TurnServer | null;
  audioDevice: string;
  videoDevice: string;
  /** RNNoise on the microphone, over the browser's own noise suppression. */
  noiseReduction: boolean;
  ai: AiSettings;
  screenQuality: ScreenQuality;
  layout: Layout;
  /** How camera videos sit in their tiles; a shared screen always starts whole. */
  videoFit: VideoFit;
  /**
   * The language translations land in, as a BCP 47 tag;
   * "" follows the browser's.
   */
  language: string;
}

export function defaultSettings(): Settings {
  return {
    nick: "",
    nostr: { enabled: true, relays: [...DEFAULT_RELAYS] },
    torrent: { enabled: true, trackers: [...DEFAULT_TRACKERS] },
    manual: { enabled: true },
    stun: [...DEFAULT_STUN],
    turn: null,
    audioDevice: "",
    videoDevice: "",
    noiseReduction: false,
    ai: { translateChat: false },
    screenQuality: "detail",
    layout: "auto",
    videoFit: "contain",
    language: "",
  };
}

const KEY = "veil.settings.v1";

const strList = (x: unknown, fallback: string[]): string[] =>
  Array.isArray(x)
    ? x.filter((s): s is string => typeof s === "string" && s.length < 512).slice(0, 32)
    : fallback;

/** Merges stored JSON over the defaults, dropping anything malformed. */
export function parseSettings(raw: string | null): Settings {
  const d = defaultSettings();
  if (!raw) return d;
  let x: Record<string, unknown>;
  try {
    x = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return d;
  }
  if (typeof x !== "object" || x === null) return d;
  const obj = (v: unknown) =>
    typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  const nostr = obj(x.nostr);
  const torrent = obj(x.torrent);
  const manual = obj(x.manual);
  const turn = obj(x.turn);
  const ai = obj(x.ai);
  return {
    nick: typeof x.nick === "string" ? x.nick.slice(0, 40) : d.nick,
    nostr: {
      enabled: typeof nostr.enabled === "boolean" ? nostr.enabled : d.nostr.enabled,
      relays: strList(nostr.relays, d.nostr.relays),
    },
    torrent: {
      enabled: typeof torrent.enabled === "boolean" ? torrent.enabled : d.torrent.enabled,
      trackers: strList(torrent.trackers, d.torrent.trackers),
    },
    manual: { enabled: typeof manual.enabled === "boolean" ? manual.enabled : d.manual.enabled },
    stun: strList(x.stun, d.stun),
    turn:
      typeof turn.urls === "string" && turn.urls
        ? {
            urls: turn.urls,
            username: String(turn.username ?? ""),
            credential: String(turn.credential ?? ""),
          }
        : null,
    audioDevice: typeof x.audioDevice === "string" ? x.audioDevice : "",
    videoDevice: typeof x.videoDevice === "string" ? x.videoDevice : "",
    noiseReduction: typeof x.noiseReduction === "boolean" ? x.noiseReduction : d.noiseReduction,
    ai: {
      translateChat: typeof ai.translateChat === "boolean" ? ai.translateChat : d.ai.translateChat,
    },
    screenQuality:
      x.screenQuality === "detail" || x.screenQuality === "motion"
        ? x.screenQuality
        : d.screenQuality,
    layout:
      x.layout === "auto" || x.layout === "grid" || x.layout === "spotlight" ? x.layout : d.layout,
    videoFit:
      x.videoFit === "contain" || x.videoFit === "cover" || x.videoFit === "fill"
        ? x.videoFit
        : d.videoFit,
    language:
      typeof x.language === "string" && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(x.language)
        ? x.language
        : d.language,
  };
}

function load(): Settings {
  try {
    return parseSettings(localStorage.getItem(KEY));
  } catch {
    return defaultSettings();
  }
}

export const settings = signal<Settings>(load());

/** The TURN password, sealed. */
const TURN_KEY = "veil.turn.v2";
const turnSealer: Sealer = sealerFor(TURN_KEY);
/** The password last stored sealed (or found there), to seal only a changed one. */
let sealedCredential = "";

/** Writes the preferences, the TURN password left out. False when storage refused them. */
function persist(next: Settings): boolean {
  const kept = next.turn ? { ...next, turn: { ...next.turn, credential: "" } } : next;
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
    return true;
  } catch {
    // Private mode or storage full: keep the in-memory value.
    return false;
  }
}

/** Stores the TURN password sealed (none: removes it). False when it could not be kept. */
async function sealTurn(credential: string, sealer: Sealer = turnSealer): Promise<boolean> {
  try {
    if (credential) localStorage.setItem(TURN_KEY, await sealer.seal(credential));
    else localStorage.removeItem(TURN_KEY);
    sealedCredential = credential;
    return true;
  } catch {
    return false;
  }
}

/**
 * Saves the preferences. Resolves false when they, or the TURN password, could not be stored:
 * they last until the page is reloaded.
 */
export function saveSettings(next: Settings): Promise<boolean> {
  settings.value = next;
  const stored = persist(next);
  const credential = next.turn?.credential ?? "";
  if (credential === sealedCredential) return Promise.resolve(stored);
  return sealTurn(credential).then((sealed) => sealed && stored);
}

/**
 * Brings the TURN password back from its sealed copy. One kept in clear by an earlier version is
 * sealed, then dropped.
 */
export async function loadTurn(sealer: Sealer = turnSealer): Promise<void> {
  await bringBackTurn(sealer);
}

async function bringBackTurn(sealer: Sealer): Promise<void> {
  const turn = settings.value.turn;
  if (!turn) return;
  if (turn.credential) {
    if (await sealTurn(turn.credential, sealer)) persist(settings.value);
    return;
  }
  try {
    const raw = localStorage.getItem(TURN_KEY);
    if (!raw) return;
    const credential = await sealer.open(raw);
    if (sealer.needsMigration?.(raw)) {
      try {
        const upgraded = await sealer.seal(credential);
        if (localStorage.getItem(TURN_KEY) === raw) localStorage.setItem(TURN_KEY, upgraded);
      } catch {
        /* keep the old ciphertext on failure */
      }
    }
    sealedCredential = credential;
    if (settings.value.turn === turn)
      settings.value = { ...settings.value, turn: { ...turn, credential } };
  } catch {
    // No storage, or no key to open it: no TURN password.
  }
}

/**
 * Takes over what another tab just saved: this one would otherwise write its older copy back over
 * it with the next change. The TURN password comes from its own sealed record.
 */
export function adoptStored(raw: string | null, sealer: Sealer = turnSealer): Promise<void> {
  // Cleared, not changed: what this tab holds is the last copy.
  if (raw === null) return Promise.resolve();
  settings.value = parseSettings(raw);
  return bringBackTurn(sealer);
}

/**
 * What the Settings form saves: the fields changed in it since it was opened with `base`, over the
 * preferences as they are now. Another tab may have saved others meanwhile.
 */
export function applyDraft(base: Settings, draft: Settings, current: Settings): Settings {
  const pick = <T>(from: T, to: T, now: T): T =>
    JSON.stringify(from) === JSON.stringify(to) ? now : to;
  const pickTurn = (from: TurnServer | null, to: TurnServer | null, now: TurnServer | null) =>
    from && to && now
      ? {
          urls: pick(from.urls, to.urls, now.urls),
          username: pick(from.username, to.username, now.username),
          credential: pick(from.credential, to.credential, now.credential),
        }
      : pick(from, to, now);
  return {
    ...current,
    nick: pick(base.nick, draft.nick, current.nick),
    nostr: {
      enabled: pick(base.nostr.enabled, draft.nostr.enabled, current.nostr.enabled),
      relays: pick(base.nostr.relays, draft.nostr.relays, current.nostr.relays),
    },
    torrent: {
      enabled: pick(base.torrent.enabled, draft.torrent.enabled, current.torrent.enabled),
      trackers: pick(base.torrent.trackers, draft.torrent.trackers, current.torrent.trackers),
    },
    manual: { enabled: pick(base.manual.enabled, draft.manual.enabled, current.manual.enabled) },
    stun: pick(base.stun, draft.stun, current.stun),
    turn: pickTurn(base.turn, draft.turn, current.turn),
  };
}

/** Keeps the preferences in step with the other tabs, which fire `storage` events here. */
export function followOtherTabs(target: EventTarget): void {
  target.addEventListener("storage", (e) => {
    const { key } = e as StorageEvent;
    if (key !== KEY && key !== TURN_KEY) return;
    try {
      void adoptStored(localStorage.getItem(KEY));
    } catch {
      // Storage refused since: keep what this tab has.
    }
  });
}
if (typeof window !== "undefined") followOtherTabs(window);

/** Settles when `p` does, or after `ms` whatever happens: storage that never answers must not block. */
export function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    p.then(done, done);
  });
}

/** An IndexedDB open that never fires must not hang Join: the room starts without the password. */
const TURN_WAIT_MS = 3000;

/** Settles once the TURN password is back (or after a few seconds): join a room after it. */
export const turnReady: Promise<void> = settleWithin(loadTurn(), TURN_WAIT_MS);

export function resetSettings(): Promise<boolean> {
  const nick = settings.value.nick;
  return saveSettings({ ...defaultSettings(), nick });
}

export function iceServers(s: Settings): RTCIceServer[] {
  const out: RTCIceServer[] = [];
  if (s.stun.length) out.push({ urls: s.stun });
  if (s.turn)
    out.push({ urls: s.turn.urls, username: s.turn.username, credential: s.turn.credential });
  return out;
}

/** Splits a textarea into URLs, keeping only ws(s)/stun(s)/turn(s) schemes. */
export function parseUrlList(text: string, schemes: readonly string[]): string[] {
  return text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s && schemes.some((p) => s.startsWith(p)));
}
