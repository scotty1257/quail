/**
 * Pinned facts: what has to survive every compaction word for word. The model writes them as JSON (constrained by
 * a schema), quail merges them with what was pinned before and renders them at the start of the kept history.
 */
export interface PinnedFacts {
  /** The user's current goal. */
  task: string;
  /** Requirements and preferences the user stated. */
  constraints: string[];
  /** Choices made, with the reason. */
  decisions: string[];
  /** Files that matter and what changed in them. */
  files: { path: string; note: string }[];
  /** Done / in progress / next. */
  progress: string;
}

export const PINNED_SCHEMA = {
  type: 'object',
  properties: {
    task: { type: 'string' },
    constraints: { type: 'array', items: { type: 'string' } },
    decisions: { type: 'array', items: { type: 'string' } },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, note: { type: 'string' } },
        required: ['path', 'note'],
      },
    },
    progress: { type: 'string' },
  },
  required: ['task', 'constraints', 'decisions', 'files', 'progress'],
};

export function compactionPrompt(previous: PinnedFacts): string {
  const had = previous.task || previous.constraints.length || previous.decisions.length || previous.files.length;
  return [
    '[compaction] This conversation is getting long and older turns are about to be removed. Write down everything needed to continue the work, as JSON:',
    "- task: the user's current goal (one or two sentences)",
    '- constraints: requirements and preferences the user stated',
    '- decisions: choices made so far and why (short)',
    '- files: each file that matters, with what changed or what is important about it',
    '- progress: what is done, what is in progress, and what comes next',
    'Facts only, concise. Keep earlier constraints and decisions unless they were reversed.',
    had ? `Already pinned (carry these forward):\n${JSON.stringify(previous)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : [];

/** The model's JSON, tolerating code fences and stray text around it. */
export function parsePinned(raw: string): PinnedFacts | undefined {
  const text = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const j = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const files = Array.isArray(j.files)
      ? j.files.flatMap((f) => {
          if (typeof f === 'string') return [{ path: f, note: '' }];
          const o = f as { path?: unknown; note?: unknown };
          return typeof o?.path === 'string' ? [{ path: o.path, note: typeof o.note === 'string' ? o.note : '' }] : [];
        })
      : [];
    return {
      task: typeof j.task === 'string' ? j.task.trim() : '',
      constraints: strings(j.constraints),
      decisions: strings(j.decisions),
      files,
      progress: typeof j.progress === 'string' ? j.progress.trim() : '',
    };
  } catch {
    return undefined;
  }
}

const dedupe = (xs: string[], cap: number) => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    const k = x.toLowerCase().replace(/\W+/g, ' ').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out.slice(-cap);
};

/** New facts win for task and progress; lists accumulate (deduplicated, newest kept when capped). */
export function mergePinned(old: PinnedFacts, next: PinnedFacts): PinnedFacts {
  const files = new Map(old.files.map((f) => [f.path, f]));
  for (const f of next.files) files.set(f.path, { path: f.path, note: f.note || files.get(f.path)?.note || '' });
  return {
    task: next.task || old.task,
    constraints: dedupe([...old.constraints, ...next.constraints], 12),
    decisions: dedupe([...old.decisions, ...next.decisions], 12),
    files: [...files.values()].slice(-20),
    progress: next.progress || old.progress,
  };
}

export function renderPinned(p: PinnedFacts): string {
  const list = (title: string, xs: string[]) => (xs.length ? `${title}:\n${xs.map((x) => `- ${x}`).join('\n')}` : '');
  return [
    p.task && `Task: ${p.task}`,
    list('Constraints', p.constraints),
    list('Decisions', p.decisions),
    list(
      'Files',
      p.files.map((f) => (f.note ? `${f.path} — ${f.note}` : f.path)),
    ),
    p.progress && `Progress: ${p.progress}`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * How a compaction ended: the history was summarized, there was too little history to summarize, or the summary
 * request stalled or was cut off (the conversation is left as it was).
 */
export type CompactOutcome = 'compacted' | 'nothing' | 'unfinished';

/** What a manual /compact tells the user for each outcome. */
export function compactNotice(outcome: CompactOutcome): { text: string; tone: 'ok' | 'info' | 'warn' } {
  if (outcome === 'compacted') return { text: 'Conversation summarized', tone: 'ok' };
  if (outcome === 'nothing') return { text: 'Nothing to compact yet', tone: 'info' };
  return {
    text: "The summary didn't finish (the model stalled or stopped early), so the conversation is unchanged. Try /compact again.",
    tone: 'warn',
  };
}
