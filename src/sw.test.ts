import { beforeEach, describe, expect, test } from "bun:test";

type Handler = (e: Record<string, unknown>) => void;

/** The few parts of a service worker's world that sw.ts uses. */
const stores = new Map<string, Map<string, string>>();
let tabs = 1;
const handlers = new Map<string, Handler>();
const pathOf = (r: Request | string) =>
  typeof r === "string" ? r : new URL(r.url).pathname.replace("/", "./");
const cacheOf = (name: string) => {
  const files = stores.get(name) ?? new Map<string, string>();
  stores.set(name, files);
  return {
    match: async (r: Request | string) => {
      const body = files.get(pathOf(r));
      return body === undefined ? undefined : new Response(body);
    },
    addAll: async () => {},
  };
};
const world = {
  self: {
    addEventListener: (type: string, fn: Handler) => handlers.set(type, fn),
    clients: { claim: async () => {}, matchAll: async () => Array(tabs).fill({}) },
    location: new URL("https://veil.maxgfr.fr/sw.js"),
    skipWaiting: async () => {},
  },
  caches: {
    open: async (name: string) => cacheOf(name),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  },
  __SW_VERSION__: "new",
  __PRECACHE__: ["./"],
};

async function load(): Promise<void> {
  const before = new Map(Object.keys(world).map((k) => [k, Reflect.get(globalThis, k)]));
  Object.assign(globalThis, world);
  try {
    await import("./sw");
  } finally {
    // `caches` stays: the handlers look it up when they run.
    for (const [k, v] of before) if (k !== "caches") Reflect.set(globalThis, k, v);
  }
}

async function activate(): Promise<void> {
  let done: Promise<unknown> = Promise.resolve();
  handlers.get("activate")?.({
    waitUntil: (p: Promise<unknown>) => {
      done = p;
    },
  });
  await done;
}

async function get(path: string): Promise<string> {
  const answers: Promise<Response>[] = [];
  handlers.get("fetch")?.({
    request: new Request(`https://veil.maxgfr.fr/${path}`),
    respondWith: (r: Promise<Response>) => void answers.push(r),
  });
  const res = await answers[0];
  if (!res) throw new Error("not handled");
  return res.text();
}

describe("service worker", () => {
  beforeEach(async () => {
    if (!handlers.size) await load();
    stores.clear();
    stores.set("veil-old", new Map([["./assets/room-old.js", "old room"]]));
    stores.set("kanbo-1", new Map());
    stores.set("veil-new", new Map([["./assets/room-new.js", "new room"]]));
  });

  test("while another tab is open, the version it runs keeps its files", async () => {
    tabs = 2;
    await activate();
    expect(await get("assets/room-old.js")).toBe("old room");
    expect(await get("assets/room-new.js")).toBe("new room");
  });

  test("with no other tab the old build goes, and never another site's cache", async () => {
    tabs = 1;
    await activate();
    expect([...stores.keys()].sort()).toEqual(["kanbo-1", "veil-new"]);
  });

  test("the page that copies the data of the old address is left to the network", async () => {
    stores.set("veil-new", new Map([["./", "the app"]]));
    await expect(get("move.html")).rejects.toThrow("not handled");
  });

  test("so are the about pages and what search engines read", async () => {
    stores.set("veil-new", new Map([["./", "the app"]]));
    for (const path of ["about/", "about/fr/", "robots.txt", "sitemap.xml", "og.png"])
      await expect(get(path)).rejects.toThrow("not handled");
  });
});
