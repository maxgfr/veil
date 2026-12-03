import { afterEach, describe, expect, test } from "bun:test";
import { checkSupport, probeSupport, UNSUPPORTED } from "./support";

const g = globalThis as { RTCPeerConnection?: unknown };
const original = g.RTCPeerConnection;

afterEach(() => {
  if (original === undefined) delete g.RTCPeerConnection;
  else g.RTCPeerConnection = original;
});

describe("checkSupport", () => {
  test("a browser without WebRTC cannot open rooms", async () => {
    delete g.RTCPeerConnection;
    expect(await probeSupport()).toBe(UNSUPPORTED);
  });

  test("WebRTC, raw deflate and WebAssembly are enough", async () => {
    g.RTCPeerConnection = class {};
    expect(await probeSupport()).toBeNull();
  });

  test("without WebAssembly (Lockdown Mode), it is reported, not thrown", async () => {
    g.RTCPeerConnection = class {};
    const w = globalThis as { WebAssembly?: unknown };
    const real = w.WebAssembly;
    delete w.WebAssembly;
    try {
      expect(await probeSupport()).toBe(UNSUPPORTED);
    } finally {
      w.WebAssembly = real;
    }
  });

  test("the result is probed once", () => {
    expect(checkSupport()).toBe(checkSupport());
  });
});
