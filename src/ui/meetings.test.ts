import { describe, expect, test } from "bun:test";
import type { SealedStore } from "llm-connect/sealed-store";
import { generateKey, decrypt as pqDecrypt, encrypt as pqEncrypt } from "pqbox";
import { concat, fromUtf8, toB64u, utf8 } from "../crypto/bytes";
import { newRoomKey, roomLink } from "../crypto/room";
import {
  followOtherTabs,
  KEEP_AFTER_END_MS,
  MAX_MEETINGS,
  type Meeting,
  type MeetingStorage,
  type MeetingStore,
  meetingStatus,
  meetingStore,
  newMeetingId,
  parseMeetings,
  readMeetings,
} from "./meetings";
import { type Sealer, sealerFor } from "./secrets";

const NOW = Date.UTC(2026, 9, 15, 12, 0);
const MIN = 60_000;
const link = roomLink("https://veil.example/", newRoomKey());
const filesLink = roomLink("https://veil.example/", newRoomKey(), "files");

let n = 0;
const meeting = (o: Partial<Meeting> = {}): Meeting => ({
  id: (n++).toString(16).padStart(32, "0"),
  title: "Sync",
  start: NOW + 60 * MIN,
  minutes: 30,
  link,
  ...o,
});

const parse = (v: unknown) => parseMeetings(JSON.stringify(v), NOW);

describe("parseMeetings", () => {
  test("keeps valid meetings as they are", () => {
    const list = [meeting(), meeting({ title: "", minutes: 120, link: filesLink })];
    expect(parse(list)).toEqual(list);
  });

  test("nothing stored, corrupt JSON or not a list gives no meetings", () => {
    expect(parseMeetings(null, NOW)).toEqual([]);
    expect(parseMeetings("", NOW)).toEqual([]);
    expect(parseMeetings("{not json", NOW)).toEqual([]);
    expect(parse({ meetings: [meeting()] })).toEqual([]);
    expect(parse("x")).toEqual([]);
  });

  test("drops entries with bad types, keeps the rest", () => {
    const good = meeting();
    const bad: unknown[] = [
      null,
      42,
      "meeting",
      { ...meeting(), id: 7 },
      { ...meeting(), id: "not-hex!" },
      { ...meeting(), title: 3 },
      { ...meeting(), title: "x".repeat(121) },
      { ...meeting(), start: "tomorrow" },
      { ...meeting(), minutes: 25 },
      { ...meeting(), minutes: "30" },
      { ...meeting(), link: "https://veil.example/#not-a-key" },
      { ...meeting(), link: 5 },
      { ...meeting(), link: `javascript:alert(1)//${link.slice(link.indexOf("#"))}` },
    ];
    expect(parse([...bad, good])).toEqual([good]);
    expect(parseMeetings(`[${JSON.stringify(good)}, {"start": 1e999}]`, NOW)).toEqual([good]);
  });

  test("duplicate ids are dropped", () => {
    const m = meeting();
    expect(parse([m, { ...m, title: "Copy" }])).toEqual([m]);
  });

  test("sorts by start", () => {
    const a = meeting({ start: NOW + 300 * MIN });
    const b = meeting({ start: NOW - 10 * MIN });
    const c = meeting({ start: NOW + 5 * MIN });
    expect(parse([a, b, c]).map((m) => m.id)).toEqual([b.id, c.id, a.id]);
  });

  test("prunes meetings that ended more than 12 hours ago", () => {
    const end = (ago: number) => NOW - ago - 30 * MIN;
    const old = meeting({ start: end(KEEP_AFTER_END_MS + MIN) });
    const recent = meeting({ start: end(KEEP_AFTER_END_MS - MIN) });
    expect(parse([old, recent])).toEqual([recent]);
  });

  test("keeps at most 50, the soonest", () => {
    const list = Array.from({ length: 60 }, (_, i) => meeting({ start: NOW + (60 - i) * MIN }));
    const out = parse(list);
    expect(out.length).toBe(MAX_MEETINGS);
    expect(out[0]?.start).toBe(NOW + MIN);
    expect(out.at(-1)?.start).toBe(NOW + 50 * MIN);
  });
});

describe("meetingStatus", () => {
  test("now, soon, ended or nothing", () => {
    expect(meetingStatus(meeting({ start: NOW - 5 * MIN }), NOW)).toEqual({ kind: "now" });
    expect(meetingStatus(meeting({ start: NOW }), NOW)).toEqual({ kind: "now" });
    expect(meetingStatus(meeting({ start: NOW + 15 * MIN }), NOW)).toEqual({
      kind: "soon",
      minutes: 15,
    });
    expect(meetingStatus(meeting({ start: NOW + 30_000 }), NOW)).toEqual({
      kind: "soon",
      minutes: 1,
    });
    expect(meetingStatus(meeting({ start: NOW + 16 * MIN }), NOW)).toBeNull();
    expect(meetingStatus(meeting({ start: NOW - 30 * MIN }), NOW)).toEqual({ kind: "ended" });
  });
});

describe("newMeetingId", () => {
  test("random 128-bit hex that the parser accepts", () => {
    const a = newMeetingId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newMeetingId()).not.toBe(a);
    expect(parse([meeting({ id: a })]).length).toBe(1);
  });
});

/** One origin's localStorage, shared by every tab. */
function sharedStorage(): MeetingStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: (k) => {
      data.delete(k);
    },
  };
}

// A shared dummy PQBox key, standing in for the IndexedDB-backed store.
const key = generateKey();
const sealedStore = (k: Uint8Array | null): Pick<SealedStore, "seal" | "unseal"> => ({
  async seal(name, value) {
    if (!k) throw new Error("no IndexedDB");
    const body = pqEncrypt(k, utf8(value), { aad: utf8(name) });
    const record = new Uint8Array(1 + body.length);
    record[0] = 3;
    record.set(body, 1);
    return record;
  },
  async unseal(name, r) {
    if (!k || !(r instanceof Uint8Array) || r[0] !== 3) return null;
    try {
      return fromUtf8(new Uint8Array(pqDecrypt(k, r.subarray(1), { aad: utf8(name) })));
    } catch {
      return null;
    }
  },
});
const sealer: Sealer = sealerFor("veil.meetings.v3", sealedStore(key));
test("reads and upgrades the historical unprefixed meeting format", async () => {
  const old = toB64u(concat(new Uint8Array(12), new Uint8Array(16)));
  const historical = sealerFor("veil.meetings.v3", {
    ...sealedStore(key),
    async unseal(name, record) {
      if (record && typeof record === "object" && "v" in record && record.v === 2) return "[]";
      return sealedStore(key).unseal(name, record);
    },
  });
  const storage = sharedStorage();
  storage.setItem("veil.meetings.v3", old);
  await meetingStore(storage, () => NOW, historical).refresh();
  const updated = storage.getItem("veil.meetings.v3") ?? "";
  expect(updated.startsWith("pq3:")).toBe(true);
  expect(await historical.open(updated)).toBe("[]");
});

const tab = (storage: MeetingStorage | null) => meetingStore(storage, () => NOW, sealer);
/** A store's first read of storage has settled. */
const opened = async (s: MeetingStore) => {
  await s.refresh();
  return s;
};
const stored = async (storage: { data: Map<string, string> }) =>
  parseMeetings(await sealer.open(storage.data.get("veil.meetings.v3") ?? ""), NOW);

const ids = (list: Meeting[]) => list.map((m) => m.id);
const storageEvent = (key: string | null) => Object.assign(new Event("storage"), { key });
const settle = () => new Promise((r) => setTimeout(r, 10));

describe("meetingStore across tabs", () => {
  test("the list is stored sealed: no room link or title in clear", async () => {
    const storage = sharedStorage();
    const a = await opened(tab(storage));
    const x = meeting({ title: "Board meeting" });
    expect(await a.add(x)).toBe(true);
    const raw = [...storage.data.values()].join("");
    expect(raw).not.toContain(x.link);
    expect(raw).not.toContain("veil.example");
    expect(raw).not.toContain("Board meeting");
    expect(await stored(storage)).toEqual([x]);
    // Another tab of this device opens it.
    expect((await opened(tab(storage))).meetings.value).toEqual([x]);
  });

  test("a list kept in clear by an earlier version is sealed, then removed", async () => {
    const storage = sharedStorage();
    const x = meeting();
    storage.data.set("veil.meetings.v1", JSON.stringify([x]));
    const a = await opened(tab(storage));
    expect(a.meetings.value).toEqual([x]);
    expect(storage.data.has("veil.meetings.v1")).toBe(false);
    expect(await stored(storage)).toEqual([x]);
  });

  test("without a sealing key, nothing is written in clear and the list lives in memory", async () => {
    const storage = sharedStorage();
    const legacy = meeting();
    storage.data.set("veil.meetings.v1", JSON.stringify([legacy]));
    const noKey = sealerFor("veil.meetings.v3", sealedStore(null));
    const a = await opened(meetingStore(storage, () => NOW, noKey));
    // The clear copy is still shown, and kept until it can be sealed.
    expect(a.meetings.value).toEqual([legacy]);
    expect(storage.data.has("veil.meetings.v1")).toBe(true);
    const x = meeting();
    expect(await a.add(x)).toBe(true);
    expect(ids(a.meetings.value)).toEqual([legacy.id, x.id].sort());
    expect(a.saved.value).toBe(false);
    expect(storage.data.has("veil.meetings.v3")).toBe(false);
  });

  test("a sealed text does not open under another name", async () => {
    const text = await sealer.seal("[]");
    expect(await sealer.open(text)).toBe("[]");
    await expect(sealerFor("veil.turn.v2", sealedStore(key)).open(text)).rejects.toThrow();
    await expect(sealer.open("short")).rejects.toThrow();
  });

  test("a meeting scheduled in another tab survives this tab's own change", async () => {
    const storage = sharedStorage();
    const tabA = await opened(tab(storage));
    const tabB = await opened(tab(storage));
    const x = meeting({ start: NOW + 10 * MIN });
    const y = meeting({ start: NOW + 20 * MIN });
    expect(await tabB.add(x)).toBe(true);
    // Tab A still shows its old list, then schedules Y.
    expect(tabA.meetings.value).toEqual([]);
    expect(await tabA.add(y)).toBe(true);
    expect(ids(tabA.meetings.value)).toEqual([x.id, y.id]);
    expect(ids(await stored(storage))).toEqual([x.id, y.id]);
    expect(tabA.saved.value).toBe(true);
  });

  test("a removal in one tab neither drops nor brings back the other tab's meetings", async () => {
    const storage = sharedStorage();
    const tabA = await opened(tab(storage));
    const tabB = await opened(tab(storage));
    const x = meeting({ start: NOW + 10 * MIN });
    const y = meeting({ start: NOW + 20 * MIN });
    const z = meeting({ start: NOW + 30 * MIN });
    await tabA.add(x);
    await tabA.add(y);
    // Tab B removes Y; tab A, unaware, removes X: Y must not come back.
    await tabB.remove(y.id);
    await tabA.remove(x.id);
    expect(tabA.meetings.value).toEqual([]);
    // Tab B, unaware of A's removal, adds Z: X must not come back either.
    await tabB.add(z);
    expect(ids(tabB.meetings.value)).toEqual([z.id]);
    await tabA.refresh();
    expect(ids(tabA.meetings.value)).toEqual([z.id]);
  });

  test("meetings scheduled in two tabs at the same moment are both kept", async () => {
    const storage = sharedStorage();
    const tabs = [await opened(tab(storage)), await opened(tab(storage))];
    const list = [0, 1, 2, 3].map((i) => meeting({ start: NOW + (i + 1) * MIN }));
    const done = await Promise.all(list.map((m, i) => tabs[i % 2]?.add(m)));
    expect(done).toEqual([true, true, true, true]);
    expect(ids(await stored(storage))).toEqual(ids(list));
    for (const t of tabs) expect(t.saved.value).toBe(true);
  });

  test("with storage full, every meeting stays until the tab closes, and goes in once there is room", async () => {
    const storage = sharedStorage();
    const set = storage.setItem;
    const before = meeting({ start: NOW + 5 * MIN });
    const t = await opened(tab(storage));
    await t.add(before);
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    const a = meeting({ start: NOW + 10 * MIN });
    const b = meeting({ start: NOW + 20 * MIN });
    expect(await t.add(a)).toBe(true);
    expect(await t.add(b)).toBe(true);
    expect(ids(t.meetings.value)).toEqual([before.id, a.id, b.id]);
    expect(t.saved.value).toBe(false);
    // Another tab changed something else: this one reads the stored list again.
    await t.refresh();
    expect(ids(t.meetings.value)).toEqual([before.id, a.id, b.id]);
    await t.remove(before.id);
    expect(ids(t.meetings.value)).toEqual([a.id, b.id]);

    storage.setItem = set;
    const c = meeting({ start: NOW + 30 * MIN });
    await t.add(c);
    expect(t.saved.value).toBe(true);
    expect(ids(await stored(storage))).toEqual([a.id, b.id, c.id]);
  });

  test("the cap counts what is stored, not this tab's copy", async () => {
    const storage = sharedStorage();
    const tabA = await opened(tab(storage));
    const tabB = await opened(tab(storage));
    for (let i = 0; i < MAX_MEETINGS; i++) await tabB.add(meeting({ start: NOW + (i + 1) * MIN }));
    expect(await tabA.add(meeting())).toBe(false);
    expect(tabA.meetings.value.length).toBe(MAX_MEETINGS);
  });

  test("a meeting a tab of an earlier version adds while its list is sealed is not dropped", async () => {
    const storage = sharedStorage();
    const [x, y] = [meeting({ start: NOW + 10 * MIN }), meeting({ start: NOW + 20 * MIN })];
    storage.data.set("veil.meetings.v1", JSON.stringify([x]));
    const slow: Sealer = {
      ...sealer,
      async seal(plain) {
        if (!plain.includes(y.id)) storage.data.set("veil.meetings.v1", JSON.stringify([x, y]));
        return sealer.seal(plain);
      },
    };
    const t = await opened(meetingStore(storage, () => NOW, slow));
    await t.refresh();
    expect(ids(t.meetings.value)).toEqual([x.id, y.id]);
    expect(ids(await stored(storage))).toEqual([x.id, y.id]);
    expect(storage.data.has("veil.meetings.v1")).toBe(false);
  });

  test("meetings waiting for room never push the last ones out of the list", async () => {
    const storage = sharedStorage();
    const set = storage.setItem;
    const tabA = await opened(tab(storage));
    const tabB = await opened(tab(storage));
    const first = Array.from({ length: MAX_MEETINGS - 2 }, (_, i) =>
      meeting({ start: NOW + (i + 10) * MIN }),
    );
    for (const m of first) await tabB.add(m);
    storage.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    const mine = [meeting({ start: NOW + MIN }), meeting({ start: NOW + 2 * MIN })];
    for (const m of mine) expect(await tabA.add(m)).toBe(true);
    storage.setItem = set;
    const late = [meeting({ start: NOW + 900 * MIN }), meeting({ start: NOW + 901 * MIN })];
    for (const m of late) expect(await tabB.add(m)).toBe(true);

    // One place for the two that wait: the other goes on waiting, and the tab says so.
    await tabA.remove(first[0]?.id ?? "");
    expect(tabA.saved.value).toBe(false);
    expect(tabA.meetings.value.length).toBe(MAX_MEETINGS + 1);
    const kept = ids(await stored(storage));
    expect(kept).toContain(late[1]?.id ?? "");
    expect(kept.length).toBe(MAX_MEETINGS);
    await tabA.remove(first[1]?.id ?? "");
    expect(tabA.saved.value).toBe(true);
    expect(ids(await stored(storage))).toEqual(ids(tabA.meetings.value));
  });

  test("a storage event from another tab updates the list", async () => {
    const storage = sharedStorage();
    const tabA = await opened(tab(storage));
    const tabB = await opened(tab(storage));
    const win = new EventTarget();
    followOtherTabs(tabA, win);
    const x = meeting();
    await tabB.add(x);
    win.dispatchEvent(storageEvent("veil.settings.v1"));
    await settle();
    expect(tabA.meetings.value).toEqual([]);
    win.dispatchEvent(storageEvent("veil.meetings.v3"));
    await settle();
    expect(tabA.meetings.value).toEqual([x]);
    // The whole storage cleared elsewhere comes with a null key.
    storage.data.clear();
    win.dispatchEvent(storageEvent(null));
    await settle();
    expect(tabA.meetings.value).toEqual([]);
  });

  test("without storage, meetings live in memory", async () => {
    const t = await opened(tab(null));
    const x = meeting();
    expect(await t.add(x)).toBe(true);
    expect(t.meetings.value).toEqual([x]);
    expect(t.saved.value).toBe(false);
    await t.remove(x.id);
    expect(t.meetings.value).toEqual([]);
  });

  test("a storage that refuses reads and writes falls back to memory", async () => {
    const broken: MeetingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {},
    };
    const t = await opened(tab(broken));
    const x = meeting();
    expect(t.saved.value).toBe(true);
    expect(await t.add(x)).toBe(true);
    expect(t.meetings.value).toEqual([x]);
    expect(t.saved.value).toBe(false);
  });
});

describe("readMeetings", () => {
  test("null for text that is not a JSON list, where parseMeetings gives no meetings", () => {
    expect(readMeetings("not json", NOW)).toBeNull();
    expect(readMeetings('{"a":1}', NOW)).toBeNull();
    expect(readMeetings("[]", NOW)).toEqual([]);
    expect(readMeetings(JSON.stringify([meeting()]), NOW)?.length).toBe(1);
    expect(parseMeetings("not json", NOW)).toEqual([]);
  });
});

describe("meetingStore never writes over a stored list it cannot read", () => {
  test("a stored list that does not open for now is left as it is, the change stays in memory", async () => {
    const storage = sharedStorage();
    const x = meeting({ start: NOW + 10 * MIN });
    let reachable = true;
    const flaky: Pick<SealedStore, "seal" | "unseal"> = {
      // Sealing still works: only opening fails, as when the stored text does not open for now.
      seal: (name, value) => sealedStore(key).seal(name, value),
      unseal: async (name, r) => {
        if (!reachable) throw new Error("IndexedDB timed out");
        return sealedStore(key).unseal(name, r);
      },
    };
    const t = tab(storage);
    const flakyTab = await opened(
      meetingStore(storage, () => NOW, sealerFor("veil.meetings.v3", flaky)),
    );
    await opened(t);
    expect(await t.add(x)).toBe(true);
    const raw = storage.data.get("veil.meetings.v3");

    reachable = false;
    const y = meeting({ start: NOW + 20 * MIN });
    expect(await flakyTab.add(y)).toBe(true);
    expect(flakyTab.meetings.value).toEqual([y]);
    expect(flakyTab.saved.value).toBe(false);
    expect(flakyTab.unreadable.value).toBe(true);
    await flakyTab.remove(y.id);
    expect(storage.data.get("veil.meetings.v3")).toBe(raw);

    // Back within reach: the stored list is there, whole.
    reachable = true;
    await flakyTab.refresh();
    expect(flakyTab.unreadable.value).toBe(false);
    expect(flakyTab.meetings.value).toEqual([x]);
    expect(await stored(storage)).toEqual([x]);
  });

  test("a list sealed under a key this tab does not have is never replaced", async () => {
    const storage = sharedStorage();
    const otherKey = generateKey();
    const other = sealerFor("veil.meetings.v3", sealedStore(otherKey));
    const x = meeting();
    const raw = await other.seal(JSON.stringify([x]));
    storage.data.set("veil.meetings.v3", raw);
    const t = await opened(tab(storage));
    expect(t.unreadable.value).toBe(true);
    expect(await t.add(meeting())).toBe(true);
    expect(t.saved.value).toBe(false);
    expect(storage.data.get("veil.meetings.v3")).toBe(raw);
    expect(await other.open(raw)).toBe(JSON.stringify([x]));
  });

  test("a list that opens but does not parse is kept as it is", async () => {
    const storage = sharedStorage();
    const raw = await sealer.seal("{ not a list");
    storage.data.set("veil.meetings.v3", raw);
    const t = await opened(tab(storage));
    expect(t.meetings.value).toEqual([]);
    expect(t.unreadable.value).toBe(true);
    expect(await t.add(meeting())).toBe(true);
    expect(t.saved.value).toBe(false);
    expect(storage.data.get("veil.meetings.v3")).toBe(raw);
  });

  test("an empty stored list is a list: changes are written", async () => {
    const storage = sharedStorage();
    storage.data.set("veil.meetings.v3", await sealer.seal("[]"));
    const t = await opened(tab(storage));
    const x = meeting();
    expect(await t.add(x)).toBe(true);
    expect(t.unreadable.value).toBe(false);
    expect(t.saved.value).toBe(true);
    expect(await stored(storage)).toEqual([x]);
  });
});
