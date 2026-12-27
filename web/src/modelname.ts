/**
 * The name quail web shows for a model: `Ornith 1.5 35B-A3B` for `smoke/Ornith-1.5-35B-A3B`. An id is what quail
 * routes on (a provider, then a folder or file name with its quantisation), long and full of dashes; the readable
 * name is what the owner would say. The id stays where it must be exact: the Model dialog's rows and the tooltips.
 */
import type { ModelChoice } from '../../src/interaction/models';
import { nameFromId } from '../../src/util/modelname';

/**
 * The name to show for the model `id`: its catalogue's own name when `models` holds one for it, else one read from
 * the id. Without a list (the page has not loaded the catalogue yet) the id is read.
 */
export function modelName(id: string, models?: readonly Pick<ModelChoice, 'id' | 'name'>[]): string {
  return choiceName(models?.find((m) => m.id === id) ?? { id });
}

/** The name to show for a model in a list: its catalogue's own name when it has one, else one read from its id. */
export function choiceName(m: Pick<ModelChoice, 'id' | 'name'>): string {
  return m.name ? catalogueName(m.name) : nameFromId(m.id);
}

/**
 * A hosted catalogue's name without the maker it starts with: OpenRouter's `Anthropic: Claude Sonnet 4.5` is
 * `Claude Sonnet 4.5`, since the lab is shown beside it wherever it matters.
 */
export function catalogueName(name: string): string {
  return name.replace(/^[^:]+:\s+(?=\S)/, '').trim();
}
