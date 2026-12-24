import { describe, expect, test } from "bun:test";
import {
  adoptStored,
  applyDraft,
  defaultSettings,
  followOtherTabs,
  parseSettings,
  settings,
  settleWithin,
} from "./settings";

describe("parseSettings ai", () => {
  test("keeps valid values", () => {
    expect(parseSettings(JSON.stringify({ ai: { translateChat: true } })).ai).toEqual({
      translateChat: true,
    });
  });

  test("missing or bad ai falls back to the defaults", () => {
    expect(parseSettings(JSON.stringify({ nick: "Ana" })).ai).toEqual({ translateChat: false });
    expect(parseSettings(null).ai).toEqual(defaultSettings().ai);
    expect(parseSettings(JSON.stringify({ ai: "on" })).ai).toEqual(defaultSettings().ai);
    expect(parseSettings(JSON.stringify({ ai: { translateChat: "yes" } })).ai).toEqual({
      translateChat: false,
    });
  });

  test("the old on-device model choices are dropped", () => {
    const s = parseSettings(
      JSON.stringify({
        ai: { model: "Qwen3.5-4B-q4f16_1-MLC", translateChat: true, speechModel: "whisper" },
      }),
    );
    expect(s.ai).toEqual({ translateChat: true });
  });
});

describe("parseSettings screenQuality", () => {
  test("defaults to detail", () => {
    expect(defaultSettings().screenQuality).toBe("detail");
    expect(parseSettings(null).screenQuality).toBe("detail");
    expect(parseSettings(JSON.stringify({ nick: "Ana" })).screenQuality).toBe("detail");
  });

  test("keeps a known value", () => {
    expect(parseSettings(JSON.stringify({ screenQuality: "motion" })).screenQuality).toBe("motion");
    expect(parseSettings(JSON.stringify({ screenQuality: "detail" })).screenQuality).toBe("detail");
  });

  test("an unknown value falls back to the default", () => {
    expect(parseSettings(JSON.stringify({ screenQuality: "4k" })).screenQuality).toBe("detail");
    expect(parseSettings(JSON.stringify({ screenQuality: 1 })).screenQuality).toBe("detail");
  });
});

describe("parseSettings layout", () => {
  test("defaults to auto", () => {
    expect(defaultSettings().layout).toBe("auto");
    expect(parseSettings(null).layout).toBe("auto");
  });

  test("keeps a known value", () => {
    for (const layout of ["auto", "grid", "spotlight"] as const)
      expect(parseSettings(JSON.stringify({ layout })).layout).toBe(layout);
  });

  test("an unknown value falls back to the default", () => {
    expect(parseSettings(JSON.stringify({ layout: "tiles" })).layout).toBe("auto");
    expect(parseSettings(JSON.stringify({ layout: null })).layout).toBe("auto");
  });
});

describe("parseSettings videoFit", () => {
  test("defaults to the whole picture", () => {
    expect(defaultSettings().videoFit).toBe("contain");
    expect(parseSettings(null).videoFit).toBe("contain");
  });

  test("keeps a known value", () => {
    for (const videoFit of ["contain", "cover", "fill"] as const)
      expect(parseSettings(JSON.stringify({ videoFit })).videoFit).toBe(videoFit);
  });

  test("an unknown value falls back to the default", () => {
    expect(parseSettings(JSON.stringify({ videoFit: "zoom" })).videoFit).toBe("contain");
    expect(parseSettings(JSON.stringify({ videoFit: 1 })).videoFit).toBe("contain");
  });
});

describe("parseSettings language", () => {
  test("defaults to the browser's", () => {
    expect(defaultSettings().language).toBe("");
    expect(parseSettings(null).language).toBe("");
  });

  test("keeps a language tag", () => {
    expect(parseSettings(JSON.stringify({ language: "fr-FR" })).language).toBe("fr-FR");
    expect(parseSettings(JSON.stringify({ language: "ja" })).language).toBe("ja");
  });

  test("anything else falls back to the browser's", () => {
    expect(parseSettings(JSON.stringify({ language: "<b>" })).language).toBe("");
    expect(parseSettings(JSON.stringify({ language: 7 })).language).toBe("");
  });
});

describe("another tab", () => {
  test("what it saved is taken over, not written over", async () => {
    settings.value = { ...defaultSettings(), nick: "Old" };
    await adoptStored(JSON.stringify({ ...defaultSettings(), nick: "Ana", stun: [] }));
    expect(settings.value.nick).toBe("Ana");
    expect(settings.value.stun).toEqual([]);
  });

  test("the Settings form saves what was changed in it, over what another tab saved meanwhile", () => {
    const base = { ...defaultSettings(), nick: "Old" };
    // Both forms are open; the other tab saves a new name and a TURN server.
    const turn = { urls: "turns:turn.example:443", username: "u", credential: "" };
    const current = { ...base, nick: "Ana", turn, language: "fr" };
    const draft = { ...base, torrent: { ...base.torrent, enabled: false }, stun: [] };
    expect(applyDraft(base, draft, current)).toEqual({
      ...current,
      torrent: { ...base.torrent, enabled: false },
      stun: [],
    });
    // Changed in both: the form saved last wins.
    expect(applyDraft(base, { ...base, nick: "Bea" }, current).nick).toBe("Bea");
  });

  test("the URL and the username of a TURN server changed in two tabs are both kept", () => {
    const turn = { urls: "turns:old.example:443", username: "old", credential: "c" };
    const base = { ...defaultSettings(), turn };
    const current = { ...base, turn: { ...turn, username: "new" } };
    const draft = { ...base, turn: { ...turn, urls: "turns:new.example:443" } };
    expect(applyDraft(base, draft, current).turn).toEqual({
      urls: "turns:new.example:443",
      username: "new",
      credential: "c",
    });
    // Taken out in one of them: it is out.
    expect(applyDraft(base, { ...base, turn: null }, current).turn).toBe(null);
  });

  test("a storage cleared elsewhere leaves this tab what it has", async () => {
    settings.value = { ...defaultSettings(), nick: "Ana" };
    await adoptStored(null);
    expect(settings.value.nick).toBe("Ana");
  });

  test("the keys of the other sites of this origin are ignored", () => {
    const target = new EventTarget();
    followOtherTabs(target);
    settings.value = { ...defaultSettings(), nick: "Ana" };
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "kanbo.settings" }));
    expect(settings.value.nick).toBe("Ana");
  });
});

describe("settleWithin", () => {
  test("gives up on a promise that never settles", async () => {
    const start = Date.now();
    await settleWithin(new Promise(() => {}), 30);
    expect(Date.now() - start).toBeGreaterThanOrEqual(25);
  });

  test("settles as soon as the promise does, even when it fails", async () => {
    const start = Date.now();
    await settleWithin(Promise.resolve(), 10_000);
    await settleWithin(Promise.reject(new Error("no storage")), 10_000);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
