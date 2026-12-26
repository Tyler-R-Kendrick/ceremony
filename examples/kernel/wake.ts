/** The longest a timer can be set for; a longer one would go off at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Call `run` at `at`, a time of day in milliseconds. It may be called early:
 * for a time further off than a timer reaches, or where the clock that `at`
 * was read from is behind this one. `run` has to look and, where nothing has
 * happened, set the next one. `least` is the shortest wait.
 */
export function wakeAt(
  at: number,
  run: () => void,
  least = 1,
): ReturnType<typeof setTimeout> {
  const wait = Math.max(least, at - Date.now());
  return setTimeout(run, Math.min(wait, LONGEST_TIMER_MS));
}
