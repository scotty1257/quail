import { dirname, resolve } from 'node:path';
import type { Config } from '../config';
import { type HfModel, type HfModelDetails, searchModels } from '../models/hf';
import { cachedModelDetails } from '../models/hfcache';
import { managedLocal, modelsFolderPath, readModelList } from '../models/llamastart';
import { type LocalModel, loadLocalModel } from '../models/local';
import {
  type PullProgress,
  type PullResult,
  type PullSource,
  pullLine,
  pullModel,
  readPullSource,
  routerAfterPull,
  routerNote,
} from '../models/pull';
import {
  type Effect,
  initialState,
  type ListEntry,
  type Message,
  type PickerKey,
  type PickerState,
  pickerEvent,
  pickerKey,
  pickerPaste,
} from './modelpicker';

/**
 * Runs the /model picker: holds its state, feeds keys through pickerKey, and carries out the effects (search, details,
 * pull, load, switch) with the deps it is given, feeding what they report back through pickerEvent. The Ink panel
 * subscribes to it and forwards keys; tests drive it directly. At most one piece of work runs at a time: starting
 * another, going back, or closing aborts it.
 */

/** The side effects, injectable for tests. */
export interface BrowserDeps {
  search: (query: string, signal: AbortSignal) => Promise<HfModel[]>;
  details: (repo: string, signal: AbortSignal) => Promise<HfModelDetails>;
  pull: (
    repo: string,
    quant: string,
    o: { projector: boolean; signal: AbortSignal; onProgress: (p: PullProgress) => void },
  ) => Promise<PullResult>;
  /**
   * Make the running llama-server see a new model. `listed`: it lists the model now (or none runs, and the next start
   * reads the folder), so it can be loaded; `note` says what happened when there is something to say.
   */
  afterPull: (id: string) => Promise<{ note?: string; listed: boolean }>;
  /** Where an installed model was pulled from, when quail pulled it. */
  source: (model: LocalModel) => PullSource | undefined;
  /** Load a local model: 'loaded' once in memory, 'skip' when there is no quail llama-server to load it on. */
  load: (id: string, signal: AbortSignal) => Promise<'loaded' | 'skip'>;
  /** Make `value` the session's model (or open Connect for a Connect… row): what choosing it did before #155. */
  select: (value: string) => void;
  notice: (m: Message) => void;
  /** The models folder, for the message after a stopped pull. */
  folder: string;
}

/** How often the progress line is redrawn: live enough, without re-rendering Ink on every chunk. */
const PROGRESS_MS = 200;

export class ModelBrowser {
  state: PickerState;
  /** Set by the panel: closes the picker. */
  onClose: () => void = () => {};
  private listeners = new Set<() => void>();
  private work?: AbortController;
  /** The pull in flight, for the notice when the picker closes under it. */
  private pulling?: string;
  /** The model just downloaded while llama-server is checked, for the notice when the picker closes then. */
  private finishing?: string;
  private closed = false;

  constructor(
    entries: ListEntry[],
    private readonly deps: BrowserDeps,
  ) {
    this.state = initialState(entries);
  }

  /** For useSyncExternalStore. */
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = () => this.state;

  key(k: PickerKey): void {
    if (this.closed) return;
    const { state, effect } = pickerKey(this.state, k);
    this.set(state);
    if (effect) this.run(effect);
  }

  paste(text: string): void {
    if (!this.closed) this.set(pickerPaste(this.state, text));
  }

  /** Close: stop any work, and say what became of a pull that was running. */
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.work?.abort();
    if (this.pulling)
      this.deps.notice({
        text: `Stopped downloading ${this.pulling}. What was downloaded is kept as .part files in ${this.deps.folder}: download it again from /model to resume.`,
        tone: 'info',
      });
    else if (this.finishing)
      this.deps.notice({
        text: `Downloaded local/${this.finishing}: /model local/${this.finishing} switches to it`,
        tone: 'ok',
      });
    this.pulling = undefined;
    this.finishing = undefined;
  }

  private set(state: PickerState) {
    this.state = state;
    for (const fn of this.listeners) fn();
  }

  private event(e: Parameters<typeof pickerEvent>[1]) {
    if (!this.closed) this.set(pickerEvent(this.state, e));
  }

  private close(notice?: Message) {
    this.dispose();
    if (notice) this.deps.notice(notice);
    this.onClose();
  }

  /** A fresh signal for new work, aborting what ran before. */
  private signal(): AbortSignal {
    this.work?.abort();
    this.work = new AbortController();
    return this.work.signal;
  }

  private run(effect: Effect): void {
    switch (effect.kind) {
      case 'cancel':
        this.work?.abort();
        break;
      case 'close':
        this.close(effect.notice);
        break;
      case 'select':
        this.close(effect.notice);
        this.deps.select(effect.value);
        break;
      case 'search':
        void this.search(effect.query, effect.seq);
        break;
      case 'details':
        void this.details(effect.repo, effect.seq);
        break;
      case 'localDetails':
        void this.localDetails(effect.model, effect.seq);
        break;
      case 'pull':
        void this.pull(effect);
        break;
      case 'switch':
        void this.switchTo(effect.value, effect.model, effect.seq);
        break;
    }
  }

  private async search(query: string, seq: number) {
    const signal = this.signal();
    try {
      this.event({ kind: 'searched', seq, results: await this.deps.search(query, signal) });
    } catch (e) {
      if (!signal.aborted) this.event({ kind: 'failed', seq, message: (e as Error).message });
    }
  }

  private async details(repo: string, seq: number) {
    const signal = this.signal();
    try {
      this.event({ kind: 'details', seq, details: await this.deps.details(repo, signal) });
    } catch (e) {
      if (!signal.aborted) this.event({ kind: 'failed', seq, message: (e as Error).message });
    }
  }

  /** An installed model's page: the local facts at once, the Hub's when quail pulled it (network only then). */
  private async localDetails(model: LocalModel, seq: number) {
    const source = this.deps.source(model);
    this.event({ kind: 'source', seq, source });
    if (source) await this.details(source.repo, seq);
  }

  private async pull(e: Extract<Effect, { kind: 'pull' }>) {
    const signal = this.signal();
    let drawn = 0;
    this.pulling = `${e.repo} ${e.quant}`;
    try {
      const result = await this.deps.pull(e.repo, e.quant, {
        projector: e.projector,
        signal,
        onProgress: (p) => {
          const now = Date.now();
          if (now - drawn < PROGRESS_MS && p.done !== p.total) return;
          drawn = now;
          this.event({ kind: 'progress', seq: e.seq, line: pullLine(p) });
        },
      });
      this.pulling = undefined;
      this.finishing = result.id;
      this.event({ kind: 'downloaded', seq: e.seq, id: result.id });
      const after = await this.deps
        .afterPull(result.id)
        .catch((err: Error) => ({ note: `Couldn't restart llama-server: ${err.message}`, listed: false }));
      this.finishing = undefined;
      this.event({
        kind: 'pulled',
        seq: e.seq,
        id: result.id,
        dir: result.dir,
        projector: !!result.projector,
        ...after,
      });
    } catch (err) {
      this.pulling = undefined;
      if (signal.aborted) this.event({ kind: 'stopped', seq: e.seq, folder: this.deps.folder });
      else this.event({ kind: 'failed', seq: e.seq, message: pickerError((err as Error).message) });
    }
  }

  /** Switch the session to a model, loading a local one first so the first reply doesn't sit on the load. */
  private async switchTo(value: string, model: LocalModel | undefined, seq: number) {
    if (!model || model.status === 'loaded') {
      this.close();
      return this.deps.select(value);
    }
    const signal = this.signal();
    try {
      await this.deps.load(model.id, signal);
      if (signal.aborted || this.closed) return;
      this.close();
      this.deps.select(value);
    } catch (e) {
      if (!signal.aborted) this.event({ kind: 'failed', seq, message: (e as Error).message });
    }
  }
}

/** A pull error as the picker says it: the CLI's "run quail pull again" is "choose it again" here. */
export function pickerError(message: string): string {
  return message.replace(
    /(^|[.:,] )([Rr])un quail pull again/g,
    (_, lead: string, r: string) => `${lead}${r === 'R' ? 'C' : 'c'}hoose it again`,
  );
}

/**
 * The deps that do the real work for a session's config. `baseUrl` points the Hub calls at a fake server and is for
 * tests only (HF_TOKEN goes there).
 */
export function browserDeps(
  config: Config,
  o: Pick<BrowserDeps, 'select' | 'notice'> & { baseUrl?: string },
): BrowserDeps {
  const folder = modelsFolderPath(config.local);
  const hub = { baseUrl: o.baseUrl };
  return {
    folder,
    select: o.select,
    notice: o.notice,
    search: (query, signal) => searchModels(query, { ...hub, signal }),
    details: (repo, signal) => cachedModelDetails(repo, { ...hub, signal }),
    pull: (repo, quant, p) => pullModel(repo, quant, { ...hub, ...p, folder }),
    afterPull: async (id) => {
      const local = managedLocal(config, `local/${id}`);
      if (!local) return { listed: true };
      const r = await routerAfterPull(local, id);
      return { note: routerNote(r), listed: r.kind === 'listed' || r.kind === 'restarted' || r.kind === 'down' };
    },
    source: (m) => {
      // Only a model in a folder of its own was pulled; a GGUF at the top of the models folder has no record.
      if (!m.path || resolve(dirname(m.path)) === resolve(folder)) return undefined;
      return readPullSource(dirname(m.path));
    },
    load: async (id, signal) => {
      const local = managedLocal(config, `local/${id}`);
      // No quail llama-server running: the first reply starts it and loads the model.
      if (!local || !(await readModelList(local.port))) return 'skip';
      await loadLocalModel(local, id, { signal });
      return 'loaded';
    },
  };
}
