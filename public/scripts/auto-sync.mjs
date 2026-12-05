// One read at a time. Writes are never retried by this scheduler.
// While the person is active the interval stays short; after a quiet minute it
// lengthens step by step so idle open tabs stop polling every few seconds.
// [idle shorter than, interval multiplier]: 3 s while active, 9 s after a quiet
// minute, 60 s after five quiet minutes.
export const IDLE_STEPS = [
  [60_000, 1],
  [5 * 60_000, 3],
  [Infinity, 20],
];
export const idleDelay = (interval, idleMs) =>
  interval * IDLE_STEPS.find(([limit]) => idleMs < limit)[1];
export function createAutoSync({
  idle = () => 0,
  check,
  onUnauthorized,
  visible = () => !document.hidden,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  interval = 3000,
  maxDelay = 30000,
}) {
  let active = false,
    running = false,
    timer = null,
    delay = interval,
    again = false;
  function schedule(ms) {
    clearTimer(timer);
    timer = setTimer(run, ms);
  }
  async function run() {
    if (!active || running) return;
    if (!visible()) return;
    running = true;
    try {
      await check();
      delay = idleDelay(interval, idle());
    } catch (error) {
      if (error.status === 401) {
        stop();
        onUnauthorized(error);
      } else delay = Math.min(delay * 2, maxDelay);
    } finally {
      running = false;
      if (active && visible()) schedule(again ? 0 : delay);
      again = false;
    }
  }
  function wake() {
    if (!active) return;
    clearTimer(timer);
    if (running) again = true;
    else if (visible()) schedule(0);
  }
  function start() {
    if (active) return;
    active = true;
    delay = interval;
    wake();
  }
  function stop() {
    active = false;
    again = false;
    clearTimer(timer);
  }
  return { start, stop, wake };
}
