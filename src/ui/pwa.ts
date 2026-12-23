/**
 * Service worker registration. A new version is downloaded in the background
 * but only activated when the user accepts the "Update available" banner
 * (never mid-call). Only the tab that accepted reloads: another one may be in
 * a call. It keeps working on the files of its own version, which the service
 * worker keeps while it is open, and goes on offering the update.
 */
import { signal } from "@preact/signals";
import { trustedScriptUrl } from "../security";

export const updateReady = signal(false);
let waiting: ServiceWorker | null = null;
/** This tab accepted the update: it reloads once the new version is in charge. */
let accepted = false;

export function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
  if (location.hostname === "localhost" && new URLSearchParams(location.search).has("nosw")) return;
  const url = trustedScriptUrl(new URL("./sw.js", location.href).href) as string;
  navigator.serviceWorker
    .register(url, { scope: "./", updateViaCache: "none" })
    .then((reg) => {
      const check = (w: ServiceWorker | null) => {
        if (w && navigator.serviceWorker.controller) {
          waiting = w;
          updateReady.value = true;
        }
      };
      check(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const w = reg.installing;
        w?.addEventListener("statechange", () => {
          if (w.state === "installed") check(w);
        });
      });
      setInterval(() => void reg.update().catch(() => {}), 60 * 60_000);
    })
    .catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!accepted) return;
    accepted = false;
    location.reload();
  });
}

export function applyUpdate(): void {
  // Another tab may have put the new version in charge already.
  if (waiting?.state === "installed") {
    accepted = true;
    waiting.postMessage({ type: "skip-waiting" });
  } else {
    location.reload();
  }
}
