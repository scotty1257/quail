/** A setting for one run of git, which wins over every config file. */
export type Setting = [key: string, value: string];

/**
 * The variables that give git these settings, after the `count` that its environment has already. They go in the
 * environment, as `-c` splits at the first `=` and a filter's name may hold one.
 */
export const settingsEnv = (settings: Setting[], count = 0): Record<string, string> => ({
  GIT_CONFIG_COUNT: String(count + settings.length),
  ...Object.fromEntries(
    settings.flatMap(([key, value], i) => [
      [`GIT_CONFIG_KEY_${count + i}`, key],
      [`GIT_CONFIG_VALUE_${count + i}`, value],
    ]),
  ),
});
