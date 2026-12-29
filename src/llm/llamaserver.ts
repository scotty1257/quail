import { createHash } from 'node:crypto';
import { shownAddress } from '../util/http';
import type { Capabilities, ChatRequest } from './backend';
import { BackendError, connectCode } from './backend';
import { explainRouterError, isRouterList, mustLoad } from './llamalog';
import { OpenAIBackend, refuseSignIn, toOpenAIMessages } from './openai';
import type { RemoteModel } from './providers';
import { redirectRefused } from './stayshere';
import { LLAMA_THINK_BUDGET } from './thinklevels';

/** What /props reports (the fields quail uses). */
export interface LlamaProps {
  default_generation_settings?: { n_ctx?: number; params?: Record<string, unknown> };
  n_ctx?: number;
  chat_template?: string;
  build_info?: string;
  model_path?: string;
  total_slots?: number;
  /** What the model takes besides text: `vision` when the server has a projector (`--mmproj`) for it. */
  modalities?: { vision?: boolean; audio?: boolean };
}

/**
 * How long a request waits to hear whether its model is loaded. The router answers in a few milliseconds, also while it
 * loads a model; the answer only explains the request's time, so it may cost next to none.
 */
export const STATUS_LIMIT_MS = 250;

/** One entry of /v1/models, as much as quail reads here. A router gives each a `status`. */
interface ListedModel {
  id?: string;
  status?: { value?: string };
  architecture?: { input_modalities?: string[] };
}

/**
 * llama.cpp's llama-server (`--jinja`): OpenAI-compatible chat plus exact cache counters (`timings.cache_n`),
 * /tokenize, /apply-template and per-request chat-template kwargs. In router mode (`--models-dir`, quail's own
 * `[local]` server) one server holds several models, and every request names the one it is for: chat by its `model`
 * field, /tokenize and /apply-template by a `model` field too (the router answers 400 "model name is missing from the
 * request" without it), /props by `?model=`. A single-model server ignores both.
 *
 *   [providers.llama]
 *   kind = "llama-server"
 *   baseUrl = "http://127.0.0.1:8080/v1"
 */
export class LlamaServerBackend extends OpenAIBackend {
  override readonly name = 'llama-server';
  override readonly caps: Capabilities;
  /** /props per model id ('' for none): models on one router have their own template. */
  private propsCache = new Map<string, Promise<LlamaProps | undefined>>();
  /** Model ids hasVision found can see images. */
  private seeing = new Set<string>();

  constructor(remote: RemoteModel, extra: Partial<Capabilities> = {}) {
    super(remote);
    this.caps = {
      cachedTokenCount: true,
      tokenize: true,
      renderPrompt: true,
      thinkingBudget: true,
      thinkingLevels: false,
      templateKwargs: true,
      hostPromptCache: false,
      unifiedKv: false,
      ...extra,
    };
  }

  /** Server root (the provider's baseUrl ends in /v1). */
  get root(): string {
    return this.remote.baseUrl.replace(/\/v1$/, '');
  }

  /** The router's id for `model`, which callers may pass with its provider prefix (`local/x` → `x`). */
  private modelId(model: string | undefined): string {
    if (!model) return '';
    const prefix = `${this.remote.provider}/`;
    return model.startsWith(prefix) ? model.slice(prefix.length) : model;
  }

  /** `{ model }` for a request body, when there is a model to name. */
  private named(model: string | undefined): { model?: string } {
    const id = this.modelId(model);
    return id ? { model: id } : {};
  }

  private kwargs(req: ChatRequest): Record<string, unknown> | undefined {
    const k: Record<string, unknown> = { ...(req.templateKwargs ?? {}) };
    if (req.think !== undefined) k.enable_thinking = !!req.think;
    return Object.keys(k).length ? k : undefined;
  }

  protected override body(req: ChatRequest): Record<string, unknown> {
    const body = super.body(req);
    body.cache_prompt = true; // the final chunk then carries timings: cache_n, prompt_n, draft counters
    // Chunks before the first token then say how far the prompt is read. It is no part of the prompt: /apply-template
    // is never sent it, and the cache is reused as without it. What the owner set for the provider wins, and `false`
    // leaves the field out: a proxy in front of the server may refuse one it doesn't know.
    body.return_progress ??= true;
    if (body.return_progress === false) delete body.return_progress;
    const k = this.kwargs(req);
    if (k) body.chat_template_kwargs = k;
    // A top-level field, not a template kwarg: the server counts reasoning tokens and closes the block at the budget.
    // Never `reasoning_effort`: it goes to the chat template and would change the rendered prompt.
    if (req.think === 'low' || req.think === 'medium') body.thinking_budget_tokens = LLAMA_THINK_BUDGET[req.think];
    return body;
  }

  /**
   * Only quail's own router (the `local` provider) is asked: it holds one model, so another conversation's request
   * unloads this one's. Reading its list loads nothing. A server with one model gives it no status, so for that one the
   * answer is no.
   */
  protected override async loadsModelFor(req: ChatRequest): Promise<boolean> {
    if (this.remote.provider !== 'local') return false;
    const limit = AbortSignal.timeout(STATUS_LIMIT_MS);
    const list = await this.listModels(req.signal ? AbortSignal.any([req.signal, limit]) : limit);
    return mustLoad(list?.find((m) => m?.id === this.modelId(req.model)));
  }

  /** What `path` answers, or undefined when it fails for any reason. */
  private async get<T>(path: string, signal: AbortSignal): Promise<T | undefined> {
    try {
      const res = await fetch(`${this.root}${path}`, { headers: this.authHeaders(), signal });
      return res.ok ? ((await res.json()) as T) : undefined;
    } catch {
      return undefined;
    }
  }

  /** The entries of /v1/models, or undefined when the server doesn't list any that way. */
  private async listModels(signal: AbortSignal): Promise<ListedModel[] | undefined> {
    const list = (await this.get<{ data?: ListedModel[] }>('/v1/models', signal))?.data;
    return Array.isArray(list) ? list : undefined;
  }

  /** Every request to the server carries the key: `llama-server --api-key` answers 401 to /props without it. */
  private authHeaders(): Record<string, string> {
    return this.remote.apiKey ? { Authorization: `Bearer ${this.remote.apiKey}` } : {};
  }

  private async post<T>(
    path: string,
    body: unknown,
    { signal, holdsMoney }: Pick<ChatRequest, 'signal' | 'holdsMoney'> = {},
  ): Promise<T> {
    refuseSignIn(this.remote);
    let res: Response;
    try {
      res = await fetch(`${this.root}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify(body),
        signal,
        redirect: 'error', // the text can be a conversation's, and only this address was judged
      });
    } catch (e) {
      const passedOn = redirectRefused(e, `llama-server at ${shownAddress(this.root)}`, holdsMoney);
      if (passedOn) throw passedOn;
      throw new BackendError(
        `Can't reach llama-server at ${shownAddress(this.root)}.`,
        'unavailable',
        undefined,
        connectCode(e),
      );
    }
    if (!res.ok)
      throw new BackendError(
        explainRouterError(`llama-server ${path} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`),
        res.status < 500 ? 'bad_request' : 'server',
        res.status,
      );
    return (await res.json()) as T;
  }

  async tokenize(text: string, model?: string): Promise<number[]> {
    const j = await this.post<{ tokens: (number | { id: number })[] }>('/tokenize', {
      ...this.named(model),
      content: text,
      add_special: false,
    });
    return j.tokens.map((t) => (typeof t === 'number' ? t : t.id));
  }

  /** The prompt the server builds for this request (generation prompt included). */
  async renderPrompt(req: ChatRequest): Promise<string> {
    const body: Record<string, unknown> = {
      ...this.named(req.model),
      messages: toOpenAIMessages(req.messages, { reasoning: req.replayThinking }),
    };
    if (req.tools?.length) body.tools = req.tools;
    const k = this.kwargs(req);
    if (k) body.chat_template_kwargs = k;
    const j = await this.post<{ prompt: string }>('/apply-template', body, req);
    return j.prompt;
  }

  /**
   * What /props says for `model`, cached per model once it answers. On a router this loads the model when it isn't
   * loaded, as any request does.
   */
  props(model?: string): Promise<LlamaProps | undefined> {
    const id = this.modelId(model);
    let p = this.propsCache.get(id);
    if (!p) {
      const query = id ? `?model=${encodeURIComponent(id)}` : '';
      // Generous: on a router this loads the model, about a minute for the 35B from a cold disk.
      p = fetch(`${this.root}/props${query}`, { headers: this.authHeaders(), signal: AbortSignal.timeout(120_000) })
        .then((r) => (r.ok ? (r.json() as Promise<LlamaProps>) : undefined))
        .catch(() => undefined)
        .then((props) => {
          // A failure (still loading, the server down) is asked again next time, not remembered.
          if (!props) this.propsCache.delete(id);
          return props;
        });
      this.propsCache.set(id, p);
    }
    return p;
  }

  /**
   * Whether `model` can see images, or undefined when the server can't say. A router answers from /v1/models
   * (`architecture.input_modalities`), which doesn't load the model: its /props?model= would, unloading the one in
   * use. A single-model server answers from /props (`modalities.vision`). A yes is remembered; a no is asked again,
   * since a router restarted after a projector was added to the model's folder then says yes. A message with an image
   * waits for the answer, so the two addresses share one limit.
   */
  async hasVision(model?: string): Promise<boolean | undefined> {
    const id = this.modelId(model);
    if (this.seeing.has(id)) return true;
    const signal = AbortSignal.timeout(5000);
    const list = await this.listModels(signal);
    const vision =
      list && isRouterList(list)
        ? list.find((m) => m.id === id)?.architecture?.input_modalities?.includes('image')
        : (await this.get<LlamaProps>('/props', signal))?.modalities?.vision;
    if (vision) this.seeing.add(id);
    return vision;
  }

  async templateHash(model?: string): Promise<string | undefined> {
    const t = (await this.props(model))?.chat_template;
    return t ? createHash('sha256').update(t).digest('hex').slice(0, 12) : undefined;
  }
}
