import { CONFIG_FIELDS } from '../config/fields';
import { DEFAULT_PROVIDERS, type Provider } from '../llm/providers';

/*
 * Where the desktop app does what `quail doctor` names a command for. Health shows the same checks there, but the app
 * has no `quail` command, so its advice names a page, a setting or the terminal beside a conversation.
 */

/** config.toml, for a key Settings has no field for: its Engine section opens the file. */
export const CONFIG_FILE = 'config.toml (Settings ▸ Engine)';

/** The app's own terminal, which opens beside a conversation and not on Health. */
export const TERMINAL_PANE = "a conversation's terminal (View ▸ Terminal)";

/** A command to type, with where. */
export const inTerminalPane = (command: string) => `\`${command}\` in ${TERMINAL_PANE}`;

/** The key variables Settings ▸ Keys lists for models; electron/messages.ts takes them from the same table. */
const LISTED_KEYS = new Set(Object.values(DEFAULT_PROVIDERS).map((p) => p.apiKeyEnv));

/** How to give the provider `name` the key it lacks. */
export function setKeyAdvice(name: string, provider: Provider | undefined): string {
  const key = provider?.apiKeyEnv;
  if (!key) return `Set apiKey under [providers.${name}] in ${CONFIG_FILE}`;
  if (LISTED_KEYS.has(key)) return `Set ${key} in Settings ▸ Keys`;
  return `Export ${key} in ~/.zshrc, then quit and reopen Quail`;
}

/** How to give a role another model. Settings has no field for some roles, such as embed. */
export function changeModelAdvice(role: string): string {
  return CONFIG_FIELDS.some((f) => f.key === `models.${role}`)
    ? 'choose another model in Settings ▸ Models'
    : `set models.${role} in ${CONFIG_FILE}`;
}
