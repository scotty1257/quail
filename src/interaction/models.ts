/**
 * The facts every surface shows and filters models on: who made a model, where it runs and what it costs. Pure, with
 * no `node:` import, so the browser bundle uses the same types and `filterModels` as the terminal and the engine
 * (which gathers the list in ./modellist.ts).
 */

import { folded } from '../store/match';

/**
 * `local`: on this machine (quail's llama-server, Ollama, a server on localhost). `remote`: a hosted provider, Ollama's
 * cloud, or an Ollama on another computer.
 */
export type ModelLocation = 'local' | 'remote';

/**
 * What a model costs: `free` for a local model and a zero-priced hosted one, US$ per million prompt and completion
 * tokens when the provider's catalogue says, and `unknown` for a remote model no catalogue prices (a configured
 * `[providers.x] models` entry, an Ollama on another computer).
 */
export type ModelCost = 'free' | 'unknown' | { prompt: number; completion: number };

/** One model a session can run on. */
export interface ModelChoice {
  /** The name quail routes on, as `/model <id>` and `session.open` take it (`local/a`, `openrouter/qwen/qwen3`). */
  id: string;
  /** What a list shows for it. */
  label: string;
  /**
   * The provider's own name for it, when its catalogue gives one (OpenRouter's `Anthropic: Claude Sonnet 4.5`).
   * quail web shows it in place of a name read from the id.
   */
  name?: string;
  /** The maker, lowercased (`qwen`, `google`, `anthropic`); `unknown` when the id and the file name don't say. */
  lab: string;
  location: ModelLocation;
  cost: ModelCost;
  /** The other things a row says, joined with " · ": context size, vision, size on disk, loaded. */
  detail?: string;
}

/** What `filterModels` narrows on; a field left out matches every model. */
export interface ModelFilter {
  location?: ModelLocation;
  /** A lab as `ModelChoice.lab` names it; case is ignored. */
  lab?: string;
  /**
   * The most a million input (prompt) tokens may cost, in US$. Only the input price is compared, never the output
   * one: an agent resends the conversation every step, so input is most of a bill, and a chip that uses this reads
   * "input under $1/M". 0 keeps the free models only. A free model always passes; a model with an unknown price
   * never does.
   */
  maxCost?: number;
  /** Words that must all appear in the id, label, lab, location, price or detail; case is ignored. */
  text?: string;
}

/**
 * Hugging Face accounts that repackage other labs' models as GGUF: as a vendor prefix they say nothing about who
 * made the model, so the name is read instead.
 */
const REPACKAGERS = new Set(['unsloth', 'bartowski', 'lmstudio-community', 'mradermacher', 'ggml-org', 'thebloke']);

/** A model family's name → its lab, spelled as OpenRouter's vendor prefixes spell it. The first match wins. */
const FAMILIES: [RegExp, string][] = [
  // First the labs that build on another lab's model and keep its name (deepseek-r1-distill-qwen, hermes-3-llama).
  [/deepseek/, 'deepseek'],
  [/hermes/, 'nousresearch'],
  [/dolphin/, 'cognitivecomputations'],
  [/qwen|qwq/, 'qwen'],
  [/gemma|gemini/, 'google'],
  [/claude/, 'anthropic'],
  [/gpt|^o[134]\b/, 'openai'],
  [/llama/, 'meta-llama'],
  [/mistral|mixtral|devstral|codestral|magistral|ministral/, 'mistralai'],
  [/nemotron/, 'nvidia'],
  [/phi-?\d/, 'microsoft'],
  [/granite/, 'ibm-granite'],
  [/grok/, 'x-ai'],
  [/kimi/, 'moonshotai'],
  [/glm/, 'z-ai'],
  [/ornith/, 'ornith'],
  [/nanbeige/, 'nanbeige'],
  [/lfm/, 'liquid'],
  [/flint/, 'recursive'],
  [/inkling/, 'thinkingmachines'],
  [/minimax/, 'minimax'],
  [/mimo/, 'xiaomi'],
  [/stepfun|^step-?\d/, 'stepfun'],
  [/ernie/, 'baidu'],
  [/hunyuan/, 'tencent'],
  [/intellect-?\d/, 'prime-intellect'],
  [/reka/, 'rekaai'],
];

/** Vendor prefixes that name a lab another provider spells differently, so a Lab selector lists each lab once. */
const LAB_ALIASES: Record<string, string> = {
  meta: 'meta-llama',
  'deepseek-ai': 'deepseek',
  ibm: 'ibm-granite',
  liquidai: 'liquid',
  recursivesi: 'recursive',
  'ornith-ai': 'ornith',
  minimaxai: 'minimax',
  xiaomimimo: 'xiaomi',
  'stepfun-ai': 'stepfun',
  primeintellect: 'prime-intellect',
  sakanaai: 'sakana',
};

/**
 * A vendor prefix as a lab. OpenRouter's aliases that follow a family's newest model (`~anthropic/claude-opus-latest`)
 * mark the vendor with a tilde; the lab is the same one.
 */
const vendorLab = (vendor: string) => {
  const name = vendor.replace(/^~/, '');
  return LAB_ALIASES[name] ?? name;
};

const familyLab = (name: string) => FAMILIES.find(([family]) => family.test(name))?.[1];

/**
 * Who made a model. A hosted id carries its vendor (`openrouter/qwen/qwen3-coder` → `qwen`); a local or bare one is
 * recognised by its family name, in the id or in the GGUF's file name (`fileName`). `unknown` when neither says.
 */
export function labOf(id: string, fileName?: string): string {
  const parts = id.toLowerCase().split('/').filter(Boolean);
  // <provider>/<vendor>/<model>: the vendor is the lab, unless it only repackaged the model.
  if (parts.length >= 3 && !REPACKAGERS.has(parts[1])) return vendorLab(parts[1]);
  const name = parts.at(-1) ?? '';
  return familyLab(name) ?? familyLab((fileName ?? '').toLowerCase()) ?? 'unknown';
}

/** A price in whole millionths of a dollar: a per-token price times a million leaves float dust (0.19999999999999998). */
const tidy = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * A catalogue's two prices (US$ per million tokens) as a cost: `free` when both come to zero, `unknown` when either
 * is not a price. OpenRouter prices its router models (`openrouter/auto`) at -1 a token, meaning "it depends".
 */
export function costOf(prompt: number, completion: number): ModelCost {
  if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion < 0) return 'unknown';
  const cost = { prompt: tidy(prompt), completion: tidy(completion) };
  return cost.prompt === 0 && cost.completion === 0 ? 'free' : cost;
}

const price = (n: number) => (n === 0 ? 'free' : n < 0.1 ? `$${n.toFixed(3)}` : `$${n.toFixed(2)}`);

/** A cost as a row shows it: "free", "$0.20/$0.60 per M" (prompt/completion), or nothing when it isn't known. */
export function costLabel(cost: ModelCost): string {
  if (cost === 'free') return 'free';
  if (cost === 'unknown') return '';
  return `${price(cost.prompt)}/${price(cost.completion)} per M`;
}

/** A model in quail's llama-server folder as a choice: local and free, its lab from the folder or the GGUF's name. */
export function localChoice(m: { id: string; path?: string }): ModelChoice {
  const id = `local/${m.id}`;
  return { id, label: id, lab: labOf(id, m.path?.split('/').at(-1)), location: 'local', cost: 'free' };
}

/** A model's facts as a row's hint starts: "qwen · local · free". An unknown lab or price is left out. */
export function factsHint(m: Pick<ModelChoice, 'lab' | 'location' | 'cost'>): string {
  return [m.lab === 'unknown' ? '' : m.lab, m.location, costLabel(m.cost)].filter(Boolean).join(' · ');
}

/** A list row's whole hint: the facts, the details, and "(current)" on the session's model. */
export function modelHint(m: ModelChoice, current?: string): string {
  return [factsHint(m), m.detail, m.id === current ? '(current)' : ''].filter(Boolean).join(' · ');
}

/** The models that pass every part of the filter, in their order. */
export function filterModels(models: ModelChoice[], filter: ModelFilter): ModelChoice[] {
  const lab = filter.lab?.toLowerCase();
  const words = folded(filter.text ?? '')
    .split(/\s+/)
    .filter(Boolean);
  return models.filter((m) => {
    if (filter.location && m.location !== filter.location) return false;
    if (lab && m.lab !== lab) return false;
    if (filter.maxCost !== undefined && !costsAtMost(m.cost, filter.maxCost)) return false;
    if (!words.length) return true;
    const hay = folded(`${m.id} ${m.label} ${modelHint(m)}`);
    return words.every((w) => hay.includes(w));
  });
}

function costsAtMost(cost: ModelCost, max: number): boolean {
  if (cost === 'free') return true;
  if (cost === 'unknown') return false;
  // A ceiling of zero asks for free models: one with free input and paid output is not free.
  return max > 0 && cost.prompt <= max;
}

/** The labs a list holds, each once, in alphabetical order with `unknown` last: what a Lab selector offers. */
export function modelLabs(models: ModelChoice[]): string[] {
  const labs = [...new Set(models.map((m) => m.lab))].sort();
  return labs.includes('unknown') ? [...labs.filter((l) => l !== 'unknown'), 'unknown'] : labs;
}
