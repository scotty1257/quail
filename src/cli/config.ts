import { type Config, ensureConfigFile } from '../config';

/** `quail config`: create the config file if it's missing and print it. */
export function configCommand(_config: Config) {
  console.log(ensureConfigFile());
}
