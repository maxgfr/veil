/**
 * Keeps the screen on while something runs that a sleeping phone would stop: a call, a file on its
 * way. The browser drops the lock whenever the page is hidden, so it is asked for again on return.
 */
export function keepAwake(): () => void {
  const api = navigator.wakeLock as WakeLock | undefined;
  if (!api) return () => {};
  let lock: WakeLockSentinel | null = null;
  let released = false;
  const ask = async () => {
    if (released || document.visibilityState !== "visible") return;
    try {
      const got = await api.request("screen");
      if (released) await got.release();
      else lock = got;
    } catch {
      // Battery saver, or refused: the screen may turn off as usual.
    }
  };
  const onVisible = () => void ask();
  document.addEventListener("visibilitychange", onVisible);
  void ask();
  return () => {
    released = true;
    document.removeEventListener("visibilitychange", onVisible);
    void lock?.release().catch(() => {});
    lock = null;
  };
}
