import { createHash } from 'node:crypto';
import type { Capabilities, ChatRequest } from './backend';
import { BackendError } from './backend';
import { OpenAIBackend, toOpenAIMessages } from './openai';
import type { RemoteModel } from './providers';

/** What /props reports (the fields quail uses). */
export interface LlamaProps {
  default_generation_settings?: { n_ctx?: number; params?: Record<string, unknown> };
  n_ctx?: number;
  chat_template?: string;
  build_info?: string;
  model_path?: string;
  total_slots?: number;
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
    const k = this.kwargs(req);
    if (k) body.chat_template_kwargs = k;
    return body;
  }

  /** Every request to the server carries the key: `llama-server --api-key` answers 401 to /props without it. */
  private authHeaders(): Record<string, string> {
    return this.remote.apiKey ? { Authorization: `Bearer ${this.remote.apiKey}` } : {};
  }

  private async post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.root}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders() },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw new BackendError(`Can't reach llama-server at ${this.root}.`, 'unavailable');
    }
    if (!res.ok)
      throw new BackendError(
        `llama-server ${path} ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`,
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
    const j = await this.post<{ prompt: string }>('/apply-template', body, req.signal);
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

  async templateHash(model?: string): Promise<string | undefined> {
    const t = (await this.props(model))?.chat_template;
    return t ? createHash('sha256').update(t).digest('hex').slice(0, 12) : undefined;
  }
}
