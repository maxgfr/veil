/**
 * Room links. A room is a 256-bit random key carried in the link's #fragment
 * (never sent to any server); everything else is derived from it in
 * crypto/secrets.ts. This module has no cryptography of its own, so the first
 * screen can parse links without loading pqbox.
 */
import { type Bytes, fromB64u, toB64u } from "./bytes";

export const ROOM_KEY_BYTES = 32;
const DAY_MS = 86_400_000;

/** A fresh room key, from the operating system's CSPRNG. */
export function newRoomKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(ROOM_KEY_BYTES));
}

export function encodeRoomKey(key: Uint8Array): string {
  return toB64u(key);
}

/**
 * Which interface a link opens. The key is the same either way: a "files"
 * member and a "call" member can share one room.
 */
export type RoomMode = "call" | "files";

const FILES_PREFIX = "files/";

/** The part of a link after "#": `<key>` for a call room, `files/<key>` for a files room. */
export function roomFragment(key: Uint8Array, mode: RoomMode = "call"): string {
  return `${mode === "files" ? FILES_PREFIX : ""}${encodeRoomKey(key)}`;
}

/** Builds the share link. `base` is the app URL without fragment. */
export function roomLink(base: string, key: Uint8Array, mode: RoomMode = "call"): string {
  return `${base.split("#")[0]}#${roomFragment(key, mode)}`;
}

/** The part after "#", which some apps write as "%23" (and "/" as "%2F") when they pass a link on. */
function fragmentOf(input: string): string {
  const s = input.trim().replace(/%23/g, "#").replace(/%2F/gi, "/");
  return s.includes("#") ? s.slice(s.lastIndexOf("#") + 1) : s;
}

/**
 * Accepts a full link, a "#fragment" or a bare key (with or without "files/"). Returns null if invalid.
 * Apps and chats append junk to links (`?fbclid=…`, a closing "."): the key is the leading 43 characters.
 */
export function parseRoomLink(input: string): Bytes | null {
  let frag = fragmentOf(input);
  if (frag.startsWith(FILES_PREFIX)) frag = frag.slice(FILES_PREFIX.length);
  const b64 = /^[A-Za-z0-9_-]{43}/.exec(frag)?.[0];
  if (!b64) return null;
  try {
    const key = fromB64u(b64);
    return key.length === ROOM_KEY_BYTES ? key : null;
  } catch {
    return null;
  }
}

export function parseRoomMode(input: string): RoomMode {
  return fragmentOf(input).startsWith(FILES_PREFIX) ? "files" : "call";
}

export function utcDay(ms: number = Date.now()): number {
  return Math.floor(ms / DAY_MS);
}
