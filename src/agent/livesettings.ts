import { type Config, isProjectMode, type Mode } from '../config';
import { searchProvider } from '../tools/web';

/** What this module reads and sets of a Session. */
interface SettingsTaker {
  readonly config: Config;
  readonly mode: Mode;
  readonly webChoice?: Config['grounding'];
  readonly offersSearch: boolean | undefined;
  grounding: Config['grounding'];
  escalateAfter: number;
}

/**
 * The settings a conversation keeps its own copy of, each with how it takes the config's value. Every other setting
 * that applies now is read from the config as it is used, and needs nothing here.
 */
const COPIED: ReadonlyMap<string, (s: SettingsTaker) => void> = new Map([
  [
    'grounding',
    (s: SettingsTaker) => {
      // Off wins, whichever of the two says it: a config that is off now may have been turned off after the choice.
      s.grounding = s.config.grounding === 'off' ? 'off' : (s.webChoice ?? s.config.grounding);
    },
  ],
  [
    'escalateAfter',
    (s: SettingsTaker) => {
      s.escalateAfter = s.config.escalateAfter;
    },
  ],
]);

/** Gives a conversation that starts, or is opened again, its copy of each setting. */
export function takeSettings(s: SettingsTaker): void {
  for (const take of COPIED.values()) take(s);
}

/**
 * Gives an open conversation a setting that was just changed in its config, and returns what the change does not reach
 * there, as a sentence to show beside "Saved.". The terminal's Settings and the hub's config.set both end here, so
 * neither can leave out a setting the other applies.
 */
export function applySetting(s: SettingsTaker, key: string): string | undefined {
  COPIED.get(key)?.(s);
  return key === 'grounding' ? searchNotReached(s) : undefined;
}

/** Why turning web search on does not let this conversation's model search, or undefined when it does. */
function searchNotReached(s: SettingsTaker): string | undefined {
  if (isProjectMode(s.mode) || s.config.grounding === 'off') return undefined;
  if (s.grounding === 'off') return 'Web search stays off in a conversation where you typed /web off.';
  if (s.grounding === 'auto' && s.offersSearch === false && searchProvider(s.config))
    return 'In a conversation that started with web search off the model still can’t search: type /web always or /clear there.';
  return undefined;
}
