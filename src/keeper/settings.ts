import { readFileSync } from 'node:fs';
import { type Config, readConfig } from '../config';
import { isHosted } from '../llm/providers';
import { configPath } from '../paths';
import type { Troubles } from './troubles';

/**
 * Whether the assistant is switched on in config.toml. `unreadable`: nobody can tell, so nothing may be done. `empty`: it
 * is off with a file that says nothing, but an editor empties a file just before it writes it.
 */
export type Switch = 'on' | 'off' | 'empty' | 'unreadable';

/** Makes a table of the running settings the same as the file has it, also where a line was taken out. */
function become<T extends object>(mine: T, file: T): void {
  for (const key of Object.keys(mine)) if (!Object.hasOwn(file, key)) Reflect.deleteProperty(mine, key);
  Object.assign(mine, file);
}

/**
 * Puts what config.toml says about the assistant into the running settings, in place: the copies that conversations
 * have share these tables, and a source reads its account there when it opens. The location is for the weather.
 */
function follow(config: Config): void {
  const { assistant, sources, share, mail, models, location } = readConfig(configPath());
  become(config.assistant, assistant);
  become(config.sources, sources);
  become(config.share, share);
  become(config.mail, mail);
  config.models.assistant = models.assistant;
  config.location = location;
}

/** What the file holds: undefined when there is none, null when it can't be opened. */
function textOf(path: string): string | undefined | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
}

const CANT_READ = "Quail can't read config.toml, so the assistant does nothing";

/**
 * Reads the main switch each time it is called, and all that belongs to it when the file changed since, which `changed`
 * is told. The keeper asks every second, since a terminal or an editor can change the file while the app runs.
 */
export function followSettings(config: Config, troubles: Troubles, changed: () => void): () => Switch {
  let last: { text: ReturnType<typeof textOf>; said: Switch } | undefined;
  return () => {
    const text = textOf(configPath());
    if (last && last.text === text) return last.said;
    if (last) changed();
    const isEmpty = text !== null && !text?.trim();
    last = { text, said: isEmpty ? 'empty' : 'unreadable' };
    if (isEmpty) return last.said;
    try {
      follow(config);
      last.said = config.assistant.on ? 'on' : 'off';
      troubles.over(CANT_READ);
    } catch (e) {
      troubles.note(CANT_READ, e);
    }
    return last.said;
  };
}

/** The model that does the assistant's own work. */
const assistantModel = ({ models }: Config): string => models.assistant || models.chat;

/** Whether that work goes to a hosted model, so it takes nothing from the owner's chats. */
export const worksElsewhere = (config: Config): boolean => isHosted(assistantModel(config));
