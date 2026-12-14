/**
 * The name quail web shows for a model: `Ornith 1.5 35B-A3B` for `smoke/Ornith-1.5-35B-A3B`. An id is what quail
 * routes on (a provider, then a folder or file name with its quantisation), long and full of dashes; the readable
 * name is what the owner would say. The id stays where it must be exact: the Model dialog's rows and the tooltips.
 */
import type { ModelChoice } from '../../src/interaction/models';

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

/** The id without the provider it starts with (`local/ornith-35b-gguf` is `ornith-35b-gguf`): the fallback name. */
export function withoutProvider(id: string): string {
  return id.slice(id.indexOf('/') + 1);
}

/**
 * Words that say how a model was packed rather than what it is: GGUF, MLX, a quantisation (q4_k_m, iq3_xxs, bf16),
 * Unsloth's dynamic `ud`, the multi-token prediction head, Ollama's `latest`. The name ends at the first one, as
 * everything after it is more of the same.
 */
const PACKING =
  /^(?:gguf|mlx|mtp|ud|imatrix|i?q\d+(?:_[a-z\d]+)*|bf16|fp16|f16|fp32|f32|fp8|int[48]|awq|gptq|exl2|qat|latest)$/i;

/** A size: total parameters (35b, 0.6b, 270m), active ones (a3b), experts (8x7b) or Gemma's effective size (e4b). */
const SIZE = /^(?:[ae]?\d+(?:\.\d+)?|\d+x\d+(?:\.\d+)?)[bm]$/i;

/** A version (1.5, v1.1, 2), or a letter and a number that name a generation as one does (R1, K2). */
const VERSION = /^(?:v?\d+(?:\.\d+)*|[a-z]\d+(?:\.\d+)?)$/i;

/** A family name with its version run on (`qwen3.8`, `nanbeige4.3`), split in two. */
const RUN_ON = /^([a-z]{2,})(\d+(?:\.\d+)*)$/i;

/** Names whose usual spelling the case rules below would not give. */
const SPELLED: Record<string, string> = { deepseek: 'DeepSeek', qwq: 'QwQ', moe: 'MoE', it: 'IT', oss: 'OSS' };

/**
 * A word as the name spells it: as the id has it when it has capitals already (Ornith), an initialism in capitals
 * (gsq is GSQ), anything else with a capital first letter (turbo is Turbo).
 */
function spell(word: string): string {
  const known = SPELLED[word.toLowerCase()];
  if (known) return known;
  if (word !== word.toLowerCase()) return word;
  if (word.length <= 4 && !/[aeiouy]/i.test(word)) return word.toUpperCase();
  return word.charAt(0).toUpperCase() + word.slice(1);
}

const spellSize = (size: string) => size.toUpperCase().replace('X', 'x');
const spellVersion = (version: string) => (/^v\d/i.test(version) ? version.slice(1) : version.toUpperCase());

/**
 * The words of a model's file or folder name up to the first packing word. A dot splits only before a letter, so
 * `3.1` stays one word and `Instruct.Q4_K_M` is two. An underscore splits what is left (`Qwen_Qwen3`), once the
 * quantisations, which are spelled with underscores, are gone.
 */
function nameWords(name: string): string[] {
  const words = name
    .replace(/\.gguf$/i, '')
    .split(/[-\s:]+|\.(?=[a-z])/i)
    .filter(Boolean);
  const packed = words.findIndex((w) => PACKING.test(w));
  return (packed < 0 ? words : words.slice(0, packed)).flatMap((w) => w.split('_')).filter(Boolean);
}

type Kind = 'size' | 'version' | 'word';

const kindOf = (word: string): Kind => (SIZE.test(word) ? 'size' : VERSION.test(word) ? 'version' : 'word');

/**
 * Where a name may stop: after the sizes when it has any, else after its first version, else after its family. The
 * first word past that ends the name, so a long fine-tune's name stays short (Qwen 3.8 27B Turbo, not the twelve
 * words after it).
 */
function anchorOf(kinds: Kind[]): number {
  let at = kinds.indexOf('size');
  if (at < 0) return kinds.indexOf('version');
  while (kinds[at + 1] === 'size') at += 1;
  return at;
}

/**
 * A readable name from a model's id: the provider and the packing dropped, the family split from its version, sizes
 * in capitals and joined (35B-A3B), and nothing after the first word past the size. An id whose name does not start
 * with a letter is not one these rules can read, and is shown without its provider.
 */
export function nameFromId(id: string): string {
  const words = nameWords(id.slice(id.lastIndexOf('/') + 1));
  const [first, ...rest] = words;
  if (!first || !/^[a-z]/i.test(first)) return withoutProvider(id);
  const runOn = first.match(RUN_ON);
  const parts = runOn ? [spell(runOn[1]), runOn[2]] : [spell(first)];
  const kinds = rest.map(kindOf);
  const anchor = anchorOf(kinds);
  for (const [i, word] of rest.entries()) {
    const kind = kinds[i];
    if (kind === 'size' && kinds[i - 1] === 'size') {
      parts[parts.length - 1] += `-${spellSize(word)}`;
      continue;
    }
    parts.push(kind === 'size' ? spellSize(word) : kind === 'version' ? spellVersion(word) : spell(word));
    if (kind === 'word' && i > anchor) break;
  }
  return parts.join(' ');
}
