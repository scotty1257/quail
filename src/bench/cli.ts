import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import chalk from 'chalk';
import { labelInChat } from '../autonomy/label';
import { note, say as sayLine } from '../cli/print';
import { type Config, isMode, keepAlive, numCtx, reasoningReplay, requestCtx, sharedKinds } from '../config';
import { namedTasks } from '../eval';
import { BackendError } from '../llm/backend';
import { keptFrom, runsOnThisMac } from '../llm/client';
import { whyKept } from '../llm/share';
import { dataDir } from '../paths';
import { theme } from '../style';
import { chatCarries } from '../util/llm';
import { wholeNumber } from '../util/number';
import { type Fixture, loadFixtures, repoBenchDir, saveFixture, userFixturesDir } from './fixture';
import { type ReplayOptions, runForced } from './forced';
import { liveTotals, runLive, sessionFixture, TIMED_OUT } from './live';
import { formatCompare, formatResult } from './report';
import { type BenchResult, benchHeader, type LiveTaskResult } from './result';
import { LIVE_TASKS } from './tasks';

const BENCH_HELP = `quail bench — measure what actually costs time in an agent loop

  quail bench run [-m model] [--out file]           forced replay of the fixtures + the live tasks
  quail bench forced [--fixtures dir] [--reasoning preserve|drop]
                                                    replay recorded sessions verbatim (1 token each):
                                                    cache reuse and prefill, comparable across runs
  quail bench live [--tasks a,b] [--record dir]     run the live coding tasks at temperature 0
  quail bench record [--tasks a,b]                  run the live tasks and save them as fixtures (bench/fixtures)
  quail bench context [--depths 8k,16k,32k,64k]   effective context: plant facts, ask late; sets the
                                                    budget compaction runs on
  quail bench resume                                what a subagent costs the parent (slot eviction)
  quail bench export <session-id>…                  turn your own sessions into private fixtures
  quail bench verify [--fixtures dir]               prefix verification: each request must extend the last
                                                    (rendered + tokenized on llama-server; by prefill on Ollama)
  quail bench compare <a.json> <b.json>             deltas, judged by wall-clock time per task
  quail bench show <file.json>

  --label name     name this run in the result file
  --fixtures dir   default: bench/fixtures plus your exported ones
  Results go to ~/.local/share/quail/bench/results/ unless --out is given.`;

export interface BenchArgs {
  model?: string;
  out?: string;
  label?: string;
  fixtures?: string;
  reasoning?: string;
  tasks?: string;
  record?: string;
  depths?: string;
}

const dim = (s: string) => chalk.hex(theme.faint)(s);
const say = (s: string) => sayLine(`  ${s}`);

function fail(msg: string): never {
  note(chalk.hex(theme.err)(`quail bench: ${msg}`));
  process.exit(1);
}

/** Say why the run failed and set exit code 1, without exiting, so the caller's cleanup still runs. */
function failed(msg: string) {
  note(chalk.hex(theme.err)(`quail bench: ${msg}`));
  process.exitCode = 1;
}

function resultsPath(label: string) {
  const dir = join(dataDir(), 'bench', 'results');
  mkdirSync(dir, { recursive: true });
  return join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label.replace(/[^\w.-]+/g, '_')}.json`);
}

function allFixtures(dir?: string): Fixture[] {
  if (dir) {
    const found = loadFixtures(resolve(dir));
    if (!found.length) fail(`no fixtures in ${dir}`);
    return found;
  }
  return [...loadFixtures(join(repoBenchDir(), 'fixtures')), ...loadFixtures(userFixturesDir())];
}

/**
 * The fixtures that may be sent to the model: for one that isn't on this Mac, those of conversations without the owner's
 * money records. Checked here too and not only where requests leave, since `verify` has the server render the prompts.
 */
async function withoutMoney(all: Fixture[], { config, model }: BenchRun): Promise<Fixture[]> {
  const sendable = all.filter((f) => !f.holdsMoney);
  if (sendable.length === all.length || (await runsOnThisMac(config.host, model))) return all;
  const count = all.length - sendable.length;
  const why = `${count} of ${all.length} fixtures have your money records in them, or don't say, so they stay on this Mac, and ${model} doesn't run here.`;
  if (!sendable.length) fail(`${why} Pick a local model with -m.`);
  note(dim(`Left out: ${why}`));
  return sendable;
}

/** The fixtures to run on this model. A conversation of the owner's that it may not have is left out, and said so. */
async function fixtures(run: BenchRun): Promise<Fixture[]> {
  const { config, model, a } = run;
  const mayHave: Fixture[] = [];
  for (const f of await withoutMoney(allFixtures(a.fixtures), run)) {
    const kinds = await keptFrom(config.host, model, chatCarries(config, labelInChat(f.label)));
    if (kinds.length) say(dim(`left out ${f.id}: this conversation ${whyKept(kinds, model)}`));
    else mayHave.push(f);
  }
  return mayHave;
}

function tasks(arg?: string) {
  const { tasks: picked, unknown } = namedTasks(LIVE_TASKS, arg);
  if (unknown.length) fail(`unknown task(s): ${unknown.join(', ')} — have: ${LIVE_TASKS.map((t) => t.id).join(', ')}`);
  return picked;
}

function isolateDb() {
  // Live tasks never touch your real memories, todos or sessions.
  process.env.QUAIL_DB = join(mkdtempSync(join(tmpdir(), 'quail-benchdb-')), 'bench.db');
}

/** What every subcommand works from: the config, the model under test and the settings it runs with. */
interface BenchRun {
  config: Config;
  model: string;
  a: BenchArgs;
  settings: { reasoning: string; think: boolean; numCtx: number; keepAlive: string };
  replay: ReplayOptions;
  replayThinking: boolean;
}

export async function benchCommand(config: Config, positionals: string[], a: BenchArgs) {
  const sub = positionals[0] ?? 'help';
  const model = a.model ?? config.models.code;
  if (a.reasoning && a.reasoning !== 'preserve' && a.reasoning !== 'drop') fail('--reasoning is preserve or drop');
  const replayThinking = (a.reasoning ?? reasoningReplay(config, model)) === 'preserve';
  const settings = {
    reasoning: replayThinking ? 'preserve' : 'drop',
    think: config.think.code,
    numCtx: numCtx(config, model),
    keepAlive: keepAlive(config, model),
  };
  const replay = {
    model,
    replayThinking,
    numCtx: numCtx(config, model),
    keepAlive: keepAlive(config, model),
    shared: sharedKinds(config),
    log: say,
  };

  const run: BenchRun = { config, model, a, settings, replay, replayThinking };
  try {
    await runSubcommand(sub, positionals, run);
  } catch (e) {
    // The server or provider said no (no key, not running, model missing): its message already says what to do, and
    // a stack would bury it. Anything else is a bug in quail, so it keeps its stack (the CLI entry prints it).
    if (!(e instanceof BackendError)) throw e;
    failed(e.message);
  }
}

async function runSubcommand(sub: string, positionals: string[], run: BenchRun) {
  const { config, model, a, settings, replay } = run;
  switch (sub) {
    case 'help':
    case '--help':
      return sayLine(BENCH_HELP);

    case 'forced': {
      const fx = await fixtures(run);
      if (!fx.length)
        fail('no fixtures — record some with `quail bench record`, or export a session with `quail bench export <id>`');
      say(dim(`forced replay · ${fx.length} fixtures · ${model} · reasoning ${settings.reasoning}`));
      const result: BenchResult = {
        ...(await benchHeader(config, model, a.label ?? 'forced', settings)),
        forced: await runForced(config.host, fx, replay),
      };
      return finish(result, a.out);
    }

    case 'live':
    case 'record': {
      isolateDb();
      const ts = tasks(a.tasks);
      const record = sub === 'record' ? (a.record ?? join(repoBenchDir(), 'fixtures')) : a.record;
      say(
        dim(
          `live · ${ts.length} tasks · ${model} · think ${settings.think}${record ? ` · recording to ${record}` : ''}`,
        ),
      );
      const { results, fixtures: recorded } = await runLive(config, ts, { model, log: say, recordDir: record });
      if (record) for (const f of recorded) saveFixture(record, f);
      const result: BenchResult = {
        ...(await benchHeader(config, model, a.label ?? sub, settings)),
        live: { tasks: results, totals: liveTotals(results) },
      };
      return finish(result, a.out);
    }

    case 'run': {
      // Read before the replay, which takes minutes: a mistyped task must not be found out after it.
      const ts = tasks(a.tasks);
      const fx = await fixtures(run);
      const header = await benchHeader(config, model, a.label ?? 'run', settings);
      let forced: BenchResult['forced'];
      if (fx.length) {
        say(dim(`forced replay · ${fx.length} fixtures · reasoning ${settings.reasoning}`));
        forced = await runForced(config.host, fx, replay);
      } else say(dim('no fixtures yet: skipping forced replay (quail bench record)'));
      isolateDb();
      say(dim(`live · ${ts.length} tasks · think ${settings.think}`));
      const { results } = await runLive(config, ts, { model, log: say });
      return finish({ ...header, forced, live: { tasks: results, totals: liveTotals(results) } }, a.out);
    }

    case 'verify':
      return verifyPrefixes(run);

    case 'context':
      return probeContext(run);

    case 'resume':
      return probeResume(run);

    case 'export': {
      const ids = positionals.slice(1);
      if (!ids.length) fail('usage: quail bench export <session-id>…');
      const store = await import('../store/db');
      const { createSession } = await import('../modes');
      for (const id of ids) {
        let row: ReturnType<typeof store.loadSession>;
        try {
          row = store.loadSession(id);
        } catch (e) {
          // Saved messages that cannot be read are not exported in part: the store's sentence says what to do.
          if (!(e instanceof store.DamagedSession)) throw e;
          fail(e.message);
        }
        if (!row) fail(`no session matching ${id}`);
        if (row.holdsMoney)
          fail(
            `“${row.title ?? row.id}” has your money records in it, so it stays in quail. Export another conversation.`,
          );
        const mode: Fixture['mode'] = isMode(row.mode) ? row.mode : 'code';
        const cwd = row.cwd && existsSync(row.cwd) ? row.cwd : process.cwd();
        const s = createSession({
          config,
          mode,
          cwd,
          model: row.model,
          id: row.id,
          messages: row.messages,
          skills: false,
          expert: false,
          browser: false,
        });
        const made = sessionFixture(s, `session-${row.id.slice(0, 8)}`, `session:${row.id}`);
        const f = row.label ? { ...made, label: row.label } : made;
        say(`${chalk.hex(theme.ok)('✔')} ${row.title ?? row.id} → ${saveFixture(userFixturesDir(), f)}`);
      }
      return;
    }

    case 'compare': {
      const [x, y] = positionals.slice(1);
      if (!x || !y) fail('usage: quail bench compare <a.json> <b.json>');
      const load = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as BenchResult;
      sayLine('\n' + formatCompare(load(x), load(y)) + '\n');
      return;
    }

    case 'show': {
      if (!positionals[1]) fail('usage: quail bench show <file.json>');
      sayLine('\n' + formatResult(JSON.parse(readFileSync(positionals[1], 'utf8')) as BenchResult) + '\n');
      return;
    }

    default:
      fail(`unknown subcommand "${sub}"\n\n${BENCH_HELP}`);
  }
}

function finish(result: BenchResult, out?: string) {
  const file = out ? resolve(out) : resultsPath(result.label);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(result, null, 1) + '\n');
  sayLine('\n' + formatResult(result));
  sayLine(dim(`\n  saved ${file}\n`));
  const stopped = stoppedTasks(result.live?.tasks ?? []);
  if (stopped.length)
    failed(
      `${stopped.length} of ${result.live!.tasks.length} live task(s) stopped on an error, so they measured nothing: ${stopped[0].error}`,
    );
}

/**
 * Live tasks the bench couldn't run: they stopped on an error (no API key, server down, model missing). A task the
 * model got wrong or ran out of time on is a measurement, not a failure of the bench, so it doesn't count.
 */
export function stoppedTasks(tasks: LiveTaskResult[]): LiveTaskResult[] {
  return tasks.filter((t) => t.error && t.error !== TIMED_OUT);
}

/** Prefix verification: every request of each fixture must extend the one before it. */
async function verifyPrefixes(run: BenchRun) {
  const { config, model, settings, replay, replayThinking } = run;
  const fx = await fixtures(run);
  if (!fx.length) fail('no fixtures to verify');
  const { backendFor } = await import('../llm/client');
  const { backend, id } = backendFor(config.host, model);
  if (backend.caps.renderPrompt) {
    const { verifyFixture } = await import('./verify');
    say(
      dim(
        `prefix verification on ${backend.name} · ${model} · reasoning ${settings.reasoning} · thinking ${config.thinking.policy === 'router' ? 'toggled per step (router)' : 'fixed'}`,
      ),
    );
    let bad = 0;
    for (const f of fx) {
      const reports = await verifyFixture(backend, f, {
        model: id,
        replayThinking,
        think: config.think.code,
        routeThink: config.thinking.policy === 'router',
      });
      const misses = reports.filter((r) => !r.ok);
      bad += misses.length;
      say(
        `${misses.length ? chalk.hex(theme.err)('✗') : chalk.hex(theme.ok)('✔')} ${f.id.padEnd(26)} ${reports.length} seams${reports.some((r) => r.exempt) ? ' (compaction exempt)' : ''}`,
      );
      for (const m of misses)
        say(
          dim(
            `    messages ${m.from}→${m.to}: diverged at char ${m.divergence!.at}/${m.prevChars}${m.prevTokens !== undefined ? `, token ${m.commonTokens}/${m.prevTokens}` : ''}\n      …${JSON.stringify(m.divergence!.before)}\n      was ${JSON.stringify(m.divergence!.was)}\n      now ${JSON.stringify(m.divergence!.now)}`,
          ),
        );
    }
    sayLine(
      bad
        ? chalk.hex(theme.err)(`\n  ${bad} seam(s) where history re-rendered differently\n`)
        : chalk.hex(theme.ok)('\n  every request extends the previous one\n'),
    );
    if (bad) process.exitCode = 1;
    return;
  }
  // No prompt rendering (Ollama): detect misses by what the server had to re-process.
  say(dim(`${backend.name} can't render prompts: checking by prefill on forced replay (detects a miss, not where)`));
  const forced = await runForced(config.host, fx, { ...replay, log: undefined });
  let bad = 0;
  for (const r of forced.fixtures) {
    bad += r.prefixMisses.length;
    say(
      `${r.prefixMisses.length ? chalk.hex(theme.err)('✗') : chalk.hex(theme.ok)('✔')} ${r.fixture.padEnd(26)} ${r.turns.length} requests${r.prefixMisses.length ? ` · re-processed old prefix at messages ${r.prefixMisses.join(', ')}` : ''}`,
    );
  }
  sayLine(
    bad
      ? chalk.hex(theme.err)(`\n  ${bad} request(s) re-processed part of the old prefix\n`)
      : chalk.hex(theme.ok)('\n  every request only evaluated its new tokens\n'),
  );
  if (bad) process.exitCode = 1;
  return;
}

/** The depths `--depths 8k,16k` names, in tokens: whole numbers, with k for 1,024. */
function parseDepths(text: string): number[] {
  return text.split(',').map((word) => {
    const [, digits, k] = /^\s*(\d+)(k?)\s*$/i.exec(word) ?? [];
    const n = wholeNumber(digits, 1);
    if (n === undefined) fail(`--depths takes token counts such as 8k,16k,32768 (got "${word.trim()}")`);
    return k ? n * 1024 : n;
  });
}

/** Effective context: plant facts early, ask for them late, and save the deepest depth that held. */
async function probeContext(run: BenchRun) {
  const { config, model, a, settings } = run;
  const { fillerCorpus, probeDepth, saveBudget, effectiveBudget } = await import('./context');
  const ctx = numCtx(config, model);
  const depths = parseDepths(a.depths ?? '8k,16k,32k,64k');
  const usable = depths.filter((d) => d <= ctx - 1024);
  if (!usable.length) fail(`no depth fits num_ctx ${ctx}: the deepest it can test is ${ctx - 1024} tokens`);
  if (usable.length < depths.length)
    say(dim(`skipping depths beyond num_ctx ${ctx}: ${depths.filter((d) => !usable.includes(d)).join(', ')}`));
  say(dim(`effective context · ${model} · facts planted early, asked at the end (incl. one two-hop)`));
  const corpus = fillerCorpus(await runsOnThisMac(config.host, model));
  const results = [];
  for (const d of usable) {
    const r = await probeDepth(config, model, d, corpus, requestCtx(config, model));
    results.push(r);
    const ok = r.correct >= r.total - (r.total >= 4 ? 1 : 0);
    say(
      `${ok ? chalk.hex(theme.ok)('✔') : chalk.hex(theme.err)('✗')} ${String(Math.round(d / 1024)).padStart(4)}k  ${r.correct}/${r.total} correct  ${dim(`${r.promptTokens.toLocaleString()} tokens · prefill ${(r.prefillMs / 1000).toFixed(1)}s`)}`,
    );
  }
  const budget = saveBudget(model, results, config.profile || undefined);
  sayLine(
    budget
      ? `\n  effective context: ${chalk.bold(budget.toLocaleString())} tokens ${dim('(saved; compaction now budgets against it)')}\n`
      : `\n  ${chalk.hex(theme.warn)('no depth held')} — the model loses facts even at ${Math.round((usable[0] ?? 0) / 1024)}k; keep num_ctx small\n`,
  );
  if (a.out)
    writeFileSync(
      resolve(a.out),
      JSON.stringify(
        {
          ...(await benchHeader(config, model, a.label ?? 'context', settings)),
          context: { results, budget: effectiveBudget(results) },
        },
        null,
        1,
      ) + '\n',
    );
  return;
}

/** What a subagent costs the parent: the resume probe on the three longest fixtures. */
async function probeResume(run: BenchRun) {
  const { config, model, a, settings, replay } = run;
  const fx = (await fixtures(run))
    .sort((x, y) => JSON.stringify(y.messages).length - JSON.stringify(x.messages).length)
    .slice(0, 3);
  if (!fx.length) fail('no fixtures');
  const { resumeProbe } = await import('./forced');
  say(dim(`subagent resume cost · ${model} · the ${fx.length} longest fixtures`));
  const rows = [];
  for (const f of fx) {
    const r = await resumeProbe(config.host, f, replay);
    rows.push(r);
    say(
      `${f.id.padEnd(26)} parent ${String(r.parentPrompt).padStart(6)} tok · child reused ${String(r.child.cachedTokens).padStart(6)}/${r.child.promptTokens} (${r.child.prefillMs} ms) · resume re-processed ${String(r.resume.evaluatedTokens).padStart(6)} tok (${r.resume.prefillMs} ms)`,
    );
  }
  if (a.out)
    writeFileSync(
      resolve(a.out),
      JSON.stringify({ ...(await benchHeader(config, model, a.label ?? 'resume', settings)), resume: rows }, null, 1) +
        '\n',
    );
  return;
}
