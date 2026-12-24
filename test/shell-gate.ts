/**
 * A shell line for a test's custom command: it leaves `started` in its folder, waits until the test puts `gate` there,
 * and says `opened`. Quail ends a shell part itself, but only while it runs: a test run that is cut off leaves the
 * shell behind. So the wait also ends once its folder is gone, and by itself within half a minute.
 */
export const WAITS_FOR_GATE = [
  'touch started; n=0',
  'while [ ! -e gate ] && [ -e started ] && [ $n -lt 1000 ]; do sleep 0.02; n=$((n+1)); done',
  'echo opened',
].join('; ');
