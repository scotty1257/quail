import { randomUUID } from 'node:crypto';
import type { Message } from 'ollama';
import { keepAlive, numCtx, type Config, type Mode } from '../config';
import { chatStream, complete, listModels, unload, type Stats } from '../llm/client';
import { saveSession } from '../store/db';
import type { Checkpoints } from '../checkpoints';
import { parseArgs, toOllamaTool, type Risk, type ToolDef, type ToolResult } from '../tools/registry';

export interface ApprovalRequest {
  tool: ToolDef;
  label: string;
  args: Record<string, unknown>;
  risk: Risk;
  preview?: string;
  /** Set when the call is dangerous and needs a human even in auto mode. */
  reason?: string;
}
export type ApprovalAnswer = 'yes' | 'always' | 'no' | { feedback: string };

export type AgentEvent =
  | { type: 'thinking'; text: string }
  | { type: 'text'; text: string }
  | { type: 'assistant'; message: Message; stats: Stats }
  | { type: 'tool_start'; id: string; name: string; label: string }
  | { type: 'tool_end'; id: string; name: string; label: string; result: ToolResult; ms: number }
  | { type: 'compacting' }
  | { type: 'compacted'; before: number }
  | { type: 'escalated'; from: string; to: string; reason: string }
  | { type: 'checkpoint' }
  | { type: 'notice'; text: string };

export interface SessionInit {
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  tools: ToolDef[];
  systemPrompt: (s: Session) => string;
  /** Runs before each turn; may yield UI events and return extra context for the user message. */
  beforeTurn?: (s: Session, input: string, signal: AbortSignal) => AsyncGenerator<AgentEvent, string | undefined>;
  id?: string;
  messages?: Message[];
  title?: string | null;
}

export class Session {
  id: string;
  config: Config;
  mode: Mode;
  cwd: string;
  model: string;
  think: boolean;
  auto: boolean;
  tools: ToolDef[];
  messages: Message[];
  summary = '';
  title: string | null;
  lastPromptTokens = 0;
  /** Tools the user said "always" to this session. */
  allowed = new Set<string>();
  /** Web grounding for ask/chat. */
  grounding: Config['grounding'];
  /** Escalate to the heavy model when the turn keeps failing. */
  escalateAfter: number;
  checkpoints?: Checkpoints;
  /** Per-turn scratch space for prompt builders (e.g. relevant memories). */
  turn: Record<string, unknown> = {};
  private buildSystem: (s: Session) => string;
  private beforeTurn?: SessionInit['beforeTurn'];

  constructor(o: SessionInit) {
    this.id = o.id ?? randomUUID();
    this.config = o.config;
    this.mode = o.mode;
    this.cwd = o.cwd;
    this.model = o.model;
    this.think = o.config.think[o.mode];
    this.auto = o.mode === 'code' && o.config.autoApprove;
    this.tools = o.tools;
    this.messages = o.messages ?? [];
    this.title = o.title ?? null;
    this.buildSystem = o.systemPrompt;
    this.beforeTurn = o.beforeTurn;
    this.grounding = o.mode === 'code' ? 'off' : o.config.grounding;
    this.escalateAfter = o.config.escalateAfter;
    const first = this.messages[0];
    if (first?.role === 'system' && first.content.startsWith('[summary]')) {
      this.summary = first.content.slice(9).trim();
      this.messages.shift();
    }
  }

  get numCtx() {
    return numCtx(this.config, this.model);
  }

  get contextUsage() {
    return this.lastPromptTokens / this.numCtx;
  }

  system(): Message {
    let s = this.buildSystem(this);
    if (this.summary) s += `\n\n## Earlier in this conversation (summary)\n${this.summary}`;
    return { role: 'system', content: s };
  }

  save() {
    if (!this.messages.length) return;
    if (!this.title) {
      const firstUser = this.messages.find((m) => m.role === 'user')?.content ?? '';
      this.title = firstUser.replace(/\s+/g, ' ').slice(0, 70) || null;
    }
    const persisted = this.summary ? [{ role: 'system', content: `[summary] ${this.summary}` }, ...this.messages] : this.messages;
    try {
      saveSession({ id: this.id, mode: this.mode, model: this.model, title: this.title, cwd: this.cwd }, persisted);
    } catch {
      // Persistence is best-effort; never break the conversation over it.
    }
  }

  clear() {
    this.messages = [];
    this.summary = '';
    this.lastPromptTokens = 0;
    this.id = randomUUID();
    this.title = null;
  }

  /** Summarize older turns into `summary` so the context window never overflows. */
  async compact(signal?: AbortSignal): Promise<boolean> {
    const userIdx = this.messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0);
    if (userIdx.length < 2) return false;
    const cut = userIdx[userIdx.length - 1]; // keep the latest user turn and everything after it
    const old = this.messages.slice(0, cut);
    const transcript = old
      .map((m) => {
        if (m.role === 'tool') return `[tool ${m.tool_name} result] ${m.content.slice(0, 600)}`;
        const calls = m.tool_calls?.map((c) => `[called ${c.function.name} ${JSON.stringify(c.function.arguments).slice(0, 200)}]`).join(' ') ?? '';
        return `${m.role.toUpperCase()}: ${m.content.slice(0, 3000)} ${calls}`.trim();
      })
      .join('\n\n');
    const summary = await complete(this.config.host, {
      model: this.config.models.fast,
      numCtx: Math.max(8192, this.numCtx),
      keepAlive: keepAlive(this.config, this.config.models.fast),
      temperature: 0.2,
      signal,
      messages: [
        {
          role: 'system',
          content:
            'Summarize this conversation so it can be continued later. Keep: the user\'s goals and preferences, decisions made, facts learned, files touched and their state, open tasks. Be concise; use bullet points. No preamble.',
        },
        { role: 'user', content: (this.summary ? `Previous summary:\n${this.summary}\n\n` : '') + transcript },
      ],
    });
    if (!summary) return false;
    this.summary = summary;
    this.messages = this.messages.slice(cut);
    this.lastPromptTokens = 0;
    return true;
  }

  private needsApproval(t: ToolDef, args: Record<string, unknown>, risk: Risk): { ask: boolean; reason?: string } {
    const reason = t.alwaysAsk?.(args as never, this.ctx(new AbortController().signal));
    if (reason) return { ask: true, reason };
    if (risk === 'safe') return { ask: false };
    if (risk === 'network') return { ask: !this.config.autoApproveNetwork && !this.allowed.has(t.name) };
    return { ask: !(this.auto || this.allowed.has(t.name)) };
  }

  private ctx(signal: AbortSignal) {
    return { cwd: this.cwd, config: this.config, signal };
  }

  /** Run one user turn: model → tools → model … until the model answers without tool calls. */
  async *run(
    input: string,
    opts: { signal: AbortSignal; approve: (r: ApprovalRequest) => Promise<ApprovalAnswer>; images?: string[] },
  ): AsyncGenerator<AgentEvent> {
    const ollamaTools = this.tools.map(toOllamaTool);
    const byName = new Map(this.tools.map((t) => [t.name, t]));
    const recentCalls: string[] = [];
    let partial = '';
    const startModel = this.model;
    let strikes = 0;
    let escalated = false;
    this.turn = {};

    let extra: string | undefined;
    if (this.beforeTurn) {
      const gen = this.beforeTurn(this, input, opts.signal);
      for (;;) {
        const r = await gen.next();
        if (r.done) {
          extra = r.value;
          break;
        }
        yield r.value;
      }
    }

    const userMsg: Message = { role: 'user', content: extra ? `${extra}\n\n${input}` : input };
    if (opts.images?.length) userMsg.images = opts.images;
    this.messages.push(userMsg);

    /** A turn that keeps failing on a small model gets handed to the heavy one. */
    const strike = async function* (this: Session, reason: string): AsyncGenerator<AgentEvent> {
      strikes++;
      if (escalated || !this.escalateAfter || strikes < this.escalateAfter) return;
      const heavy = this.config.models.heavy;
      if (!heavy || this.model === heavy) return;
      const installed = await listModels(this.config.host).then((ms) => ms.some((m) => m.name === heavy), () => false);
      if (!installed) return;
      escalated = true;
      const from = this.model;
      await unload(this.config.host, from); // make room before loading the big model
      this.model = heavy;
      yield { type: 'escalated', from, to: heavy, reason };
    }.bind(this);

    try {
      for (let step = 0; step < this.config.maxSteps; step++) {
        if (this.contextUsage > 0.75) {
          yield { type: 'compacting' };
          const before = this.lastPromptTokens;
          if (await this.compact(opts.signal)) yield { type: 'compacted', before };
        }

        let assistant: Message | undefined;
        partial = '';
        for await (const ev of chatStream(this.config.host, {
          model: this.model,
          messages: [this.system(), ...this.messages],
          tools: ollamaTools.length ? ollamaTools : undefined,
          think: this.think,
          numCtx: this.numCtx,
          keepAlive: keepAlive(this.config, this.model),
          temperature: this.config.temperature[this.mode],
          signal: opts.signal,
        })) {
          if (ev.type === 'done') {
            assistant = ev.message;
            this.lastPromptTokens = ev.stats.promptTokens + ev.stats.evalTokens;
            // Thinking is shown live but not replayed into the context.
            const { thinking: _t, ...stored } = ev.message;
            this.messages.push(stored);
            yield { type: 'assistant', message: ev.message, stats: ev.stats };
          } else {
            if (ev.type === 'text') partial += ev.text;
            yield ev;
          }
        }
        partial = '';

        const calls = assistant?.tool_calls ?? [];
        if (!calls.length) {
          // An empty reply is a failure mode of small models: retry once on the heavy model.
          if (!assistant?.content.trim() && !escalated) {
            this.messages.pop();
            strikes = Math.max(strikes, this.escalateAfter - 1);
            const before = this.model;
            for await (const ev of strike('gave an empty reply')) yield ev;
            if (this.model !== before) continue;
          }
          return;
        }

        for (const call of calls) {
          const name = call.function.name;
          const id = randomUUID();
          const tool = byName.get(name);
          const pushResult = (content: string) => this.messages.push({ role: 'tool', content, tool_name: name });

          if (!tool) {
            pushResult(`Unknown tool "${name}". Available: ${[...byName.keys()].join(', ')}.`);
            yield { type: 'tool_end', id, name, label: '', ms: 0, result: { output: 'unknown tool', isError: true, summary: 'unknown tool' } };
            yield* strike('called a tool that does not exist');
            continue;
          }
          const parsed = parseArgs(tool, call.function.arguments);
          if (!parsed.ok) {
            pushResult(parsed.error);
            yield { type: 'tool_end', id, name, label: '', ms: 0, result: { output: parsed.error, isError: true, summary: 'bad arguments' } };
            yield* strike('sent invalid tool arguments');
            continue;
          }
          const args = parsed.args;
          const label = tool.label?.(args as never) ?? '';

          const sig = `${name}:${JSON.stringify(args)}`;
          recentCalls.push(sig);
          if (recentCalls.filter((s) => s === sig).length >= 3) {
            pushResult('You already made this exact call several times. Use the earlier results, try something different, or answer the user.');
            yield { type: 'notice', text: `Stopped a repeated ${name} call` };
            yield* strike('kept repeating the same call');
            continue;
          }

          const risk = typeof tool.risk === 'function' ? tool.risk(args as never, this.ctx(opts.signal)) : tool.risk;
          const need = this.needsApproval(tool, args, risk);
          if (need.ask) {
            const preview = await tool.preview?.(args as never, this.ctx(opts.signal)).catch(() => undefined);
            const answer = await opts.approve({ tool, label, args, risk, preview, reason: need.reason });
            if (answer === 'always') this.allowed.add(tool.name);
            if (answer === 'no' || typeof answer === 'object') {
              const fb = typeof answer === 'object' ? ` The user said: ${answer.feedback}` : '';
              pushResult(`The user declined this ${name} call.${fb} Do not retry it unchanged.`);
              yield { type: 'tool_end', id, name, label, ms: 0, result: { output: 'declined', isError: true, summary: 'declined' } };
              if (answer === 'no') return; // hand control back to the user
              continue;
            }
          }

          yield { type: 'tool_start', id, name, label };
          const started = Date.now();
          let result: ToolResult;
          // Commands that ran without a human looking at them are sandboxed.
          const sandbox = risk === 'exec' && !need.ask && this.config.sandbox;
          try {
            const r = await tool.run(args as never, { ...this.ctx(opts.signal), sandbox });
            result = typeof r === 'string' ? { output: r } : r;
          } catch (e) {
            if (opts.signal.aborted) throw e;
            result = { output: `Error: ${(e as Error).message}`, isError: true, summary: (e as Error).message.slice(0, 80) };
          }
          pushResult(result.output);
          yield { type: 'tool_end', id, name, label, result, ms: Date.now() - started };
          if (opts.signal.aborted) return;
          if (result.isError) yield* strike(name === 'run_command' ? 'commands kept failing' : `${name} kept failing`);
        }
      }
      yield { type: 'notice', text: `Reached the step limit (${this.config.maxSteps}). Say "continue" to keep going.` };
    } finally {
      // Never leave an assistant tool call without a result (the next request would be malformed).
      this.repairDanglingCalls();
      // Record an interrupted reply so the model knows it was cut off (and doesn't resume it unasked).
      if (opts.signal.aborted && this.messages.at(-1)?.role !== 'assistant') {
        this.messages.push({ role: 'assistant', content: `${partial.trim()}\n\n[Interrupted by the user — stop here unless asked to continue.]`.trim() });
      }
      if (escalated && this.config.models.heavy !== startModel) {
        // Give the small model back for the next turn; the heavy one unloads on its short keep_alive.
        this.model = startModel;
      }
      this.save();
    }
  }

  private repairDanglingCalls() {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const m = this.messages[i];
      if (m.role === 'assistant' && m.tool_calls?.length) {
        const results = this.messages.slice(i + 1).filter((x) => x.role === 'tool').length;
        for (let k = results; k < m.tool_calls.length; k++)
          this.messages.push({ role: 'tool', content: 'Interrupted by the user.', tool_name: m.tool_calls[k].function.name });
        return;
      }
      if (m.role === 'user') return;
    }
  }
}
