import { describe, expect, test } from "bun:test";
import { encodeRoomKey, newRoomKey, parseRoomLink, parseRoomMode, roomLink, utcDay } from "./room";

describe("room", () => {
  test("room links round-trip and junk is rejected", () => {
    const key = newRoomKey();
    const link = roomLink("https://veil.maxgfr.fr/", key);
    expect(link).toBe(`https://veil.maxgfr.fr/#${encodeRoomKey(key)}`);
    expect(parseRoomLink(link)).toEqual(key);
    expect(parseRoomLink(`  ${encodeRoomKey(key)} `)).toEqual(key);
    expect(parseRoomLink("https://veil.maxgfr.fr/")).toBeNull();
    expect(parseRoomLink("#short")).toBeNull();
    expect(parseRoomLink(`#${encodeRoomKey(key).slice(0, 42)}`)).toBeNull();
    expect(parseRoomLink(`#${encodeRoomKey(key).slice(0, 42)}!`)).toBeNull();
  });

  test("junk appended to a link is ignored", () => {
    const key = newRoomKey();
    const link = roomLink("https://veil.maxgfr.fr/", key);
    expect(parseRoomLink(`${link}?fbclid=x`)).toEqual(key);
    expect(parseRoomLink(`${link}&utm_source=chat`)).toEqual(key);
    expect(parseRoomLink(`${link}.`)).toEqual(key);
    expect(parseRoomLink(`(${link})`)).toEqual(key);
    const files = roomLink("https://veil.maxgfr.fr/", key, "files");
    expect(parseRoomLink(`${files}?fbclid=x`)).toEqual(key);
    expect(parseRoomMode(`${files}?fbclid=x`)).toBe("files");
  });

  test("a link whose # was escaped on the way still opens its room", () => {
    const key = newRoomKey();
    const files = `https://veil.maxgfr.fr/%23files%2F${encodeRoomKey(key)}`;
    expect(parseRoomLink(files)).toEqual(key);
    expect(parseRoomMode(files)).toBe("files");
    expect(parseRoomLink(`https://veil.maxgfr.fr/%23${encodeRoomKey(key)}`)).toEqual(key);
  });

  test("files links open the files interface and carry the same key", () => {
    const key = newRoomKey();
    const files = roomLink("https://veil.maxgfr.fr/", key, "files");
    expect(files).toBe(`https://veil.maxgfr.fr/#files/${encodeRoomKey(key)}`);
    expect(parseRoomLink(files)).toEqual(key);
    expect(parseRoomMode(files)).toBe("files");
    expect(parseRoomMode(roomLink("https://veil.maxgfr.fr/", key))).toBe("call");
    expect(parseRoomLink(`files/${encodeRoomKey(key)}`)).toEqual(key);
    // Links made at the old address still open their room.
    const old = roomLink("https://maxgfr.github.io/veil/", key, "files");
    expect(parseRoomLink(old)).toEqual(key);
    expect(parseRoomMode(old)).toBe("files");
    expect(parseRoomLink("#files/short")).toBeNull();
    expect(parseRoomLink(`#other/${encodeRoomKey(key)}`)).toBeNull();
  });

  test("utcDay changes at UTC midnight", () => {
    expect(utcDay(Date.UTC(2026, 0, 2, 0, 0, 0)) - utcDay(Date.UTC(2026, 0, 1, 23, 59, 59))).toBe(
      1,
    );
  });
});
