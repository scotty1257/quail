import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { type ESTree, parseSync } from 'vite'; // comes with vitest, which runs on it
import { describe, expect, it } from 'vitest';

/** The modules a source file imports, as written in its `from '…'` clauses. */
const importsOf = (file: string) =>
  [
    ...readFileSync(join(__dirname, '..', 'src', file), 'utf8').matchAll(/^(?:import|export)[^;]*?from '([^']+)'/gms),
  ].map((m) => m[1]);

const SRC = join(__dirname, '..', 'src');

/** Every module a source file loads, static or dynamic, as a path under src/ (bare packages are left out). */
const localImportsOf = (file: string) =>
  [...readFileSync(join(SRC, file), 'utf8').matchAll(/(?:from |import\()'(\.[^']*)'/g)].map((m) =>
    normalize(join(dirname(file), m[1])),
  );

/**
 * The modules outside src/ui allowed to load the UI. cli/interactive.tsx starts Ink, and cli/settings.tsx mounts the
 * settings page on its own. cli/setup.ts and cli/memory.ts print Markdown through the UI's terminal renderer, which
 * also needs the UI's gradient and grapheme helpers. cli/sessions.ts cuts a description to the terminal's width with
 * the grapheme helpers, so a CJK or emoji sentence is measured in columns as the interface measures it.
 */
const UI_IMPORTERS = ['cli/interactive.tsx', 'cli/memory.ts', 'cli/sessions.ts', 'cli/settings.tsx', 'cli/setup.ts'];

describe('module layering', () => {
  it('keeps src/ui to itself: code outside it uses src/style.ts for colours', () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && !f.startsWith('ui/'),
    );
    const importers = sources.filter((f) => localImportsOf(f).some((m) => m.startsWith('ui/')));
    expect(importers.sort()).toEqual(UI_IMPORTERS);
  });

  // `quail -r` and `-c`, the hub's open and reopen, and /resume each made a Session from a saved one field by field,
  // and one of them leaving out a new field (the compaction count, #211) went unseen. They share one function now.
  it('builds every conversation opened from its saved copy with savedConversation', () => {
    for (const [file, from] of [
      ['cli/session.ts', 'resumed'],
      ['engine/host.ts', 'resumed'],
      ['interaction/lifecycle.ts', 'saved'],
    ]) {
      expect(readFileSync(join(SRC, file), 'utf8'), file).toContain(`...savedConversation(${from}),`);
    }
  });

  it('keeps the front-end-neutral layers (src/interaction, src/engine) free of Ink, React and src/ui', () => {
    // These are the seam a second front end (the Mac app today, a web page later) is built on: see docs/web-seam.md.
    const layers = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && (f.startsWith('interaction/') || f.startsWith('engine/')),
    );
    expect(layers.length).toBeGreaterThan(0);
    for (const file of layers) {
      expect(file, 'no .tsx in a neutral layer').toMatch(/\.ts$/);
      expect(
        importsOf(file).filter((m) => m === 'ink' || m === 'react' || m.startsWith('ink-')),
        file,
      ).toEqual([]);
      expect(
        localImportsOf(file).filter((m) => m.startsWith('ui/')),
        file,
      ).toEqual([]);
    }
  });

  it('runs slash commands from src/interaction/slash, which imports no Ink, React or src/ui', () => {
    const files = readdirSync(join(SRC, 'interaction', 'slash')).filter((f) => f.endsWith('.ts'));
    expect(files.sort()).toEqual([
      'assistant.ts',
      'general.ts',
      'history.ts',
      'host.ts',
      'image.ts',
      'index.ts',
      'mockup.ts',
      'model.ts',
      'schedule.ts',
      'session.ts',
      'tellmewhen.ts',
      'tune.ts',
      'unload.ts',
      'view3d.ts',
    ]);
    for (const f of files) {
      const file = join('interaction', 'slash', f);
      expect(
        importsOf(file).filter((m) => /^(ink|react)$|^ink-/.test(m)),
        file,
      ).toEqual([]);
      expect(
        localImportsOf(file).filter((m) => m.startsWith('ui/')),
        file,
      ).toEqual([]);
    }
    // The terminal keeps only the adapter and the shared types.
    expect(readdirSync(join(SRC, 'ui', 'slash')).sort()).toEqual(['context.ts']);
  });

  it('keeps shell command classification pure: no process handling, tool registry or UI', () => {
    const imports = importsOf('tools/classify.ts');
    expect(imports.filter((m) => /sandbox|registry|shell'?$|^ink|^react|\/ui\//.test(m))).toEqual([]);
    expect(importsOf('tools/shell.ts')).toContain('./classify');
  });

  it('runs hooks and checks through src/sandbox.ts, not the run_command tool', () => {
    const imports = importsOf('settings.ts');
    expect(imports).toContain('./sandbox');
    expect(imports).not.toContain('./tools/shell');
  });

  it('keeps settings.ts off the tools: only the shell-word parser and the tool traits it shares with them', () => {
    const tools = importsOf('settings.ts').filter((m) => m.startsWith('./tools/'));
    expect(tools.sort()).toEqual(['./tools/shellwords', './tools/traits']);
  });

  it('keeps src/sandbox.ts free of tool modules', () => {
    const tools = importsOf('sandbox.ts').filter((m) => m.startsWith('./tools/'));
    expect(tools).toEqual([]);
  });

  it('reads the date from src/clock.ts, not from the personal tools', () => {
    expect(importsOf('today.ts')).not.toContain('./tools/personal');
    expect(importsOf('today.ts')).toContain('./clock');
  });

  it('gives the agent paths and the date from pathutil and clock, not from the tool modules', () => {
    const agent = readdirSync(join(SRC, 'agent')).filter((f) => f.endsWith('.ts'));
    const fromTools = agent.flatMap((f) =>
      importsOf(`agent/${f}`).filter((m) => m === '../tools/fs' || m === '../tools/personal'),
    );
    expect(fromTools).toEqual([]);
  });

  it('keeps the tools and src/util below the agent layer', () => {
    const below = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && (f.startsWith('tools/') || f.startsWith('util/')),
    );
    expect(below.filter((f) => localImportsOf(f).some((m) => m.startsWith('agent/')))).toEqual([]);
  });

  it('has the agent import diagnostics formatting and API hints from the lsp and apidocs submodules', () => {
    expect(importsOf('agent/feedback.ts')).toEqual(expect.arrayContaining(['../lsp/diagnostics', '../apidocs/lookup']));
    expect(importsOf('lsp/index.ts')).not.toContain('./diagnostics');
    expect(importsOf('apidocs/index.ts')).not.toContain('./lookup');
  });

  /** The CLI entry point: package.json's bin and the build name cli.tsx, so it stays beside the cli/ folder. */
  const ENTRY_POINT = 'cli.tsx';

  it('has no root file in src/ that shares its name with a src/ folder', () => {
    const entries = readdirSync(SRC, { withFileTypes: true });
    const folders = new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
    const shadowing = entries
      .filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && e.name !== ENTRY_POINT)
      .filter((e) => folders.has(e.name.replace(/\.tsx?$/, '')))
      .map((e) => e.name);
    expect(shadowing).toEqual([]);
  });

  it('keeps src/pathutil.ts below the tools', () => {
    expect(importsOf('pathutil.ts').filter((m) => !m.startsWith('node:'))).toEqual([]);
  });

  describe('UI-free layers', () => {
    /** The UI packages the helper and the shared logic must never load. */
    const UI_PACKAGES = ['ink', 'react', 'react-dom'];

    /** Every .ts and .tsx file under a folder of src, as paths relative to src/; [] when the folder does not exist. */
    const sourcesUnder = (dir: string) => {
      if (!existsSync(join(SRC, dir))) return [];
      return readdirSync(join(SRC, dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => /\.tsx?$/.test(f))
        .map((f) => `${dir}/${f}`);
    };

    /**
     * Every module a source file loads, as written: static `from '…'`, side-effect `import '…'` and dynamic
     * `import('…')`, relative or bare. Regex-based, so a specifier inside a comment also counts; that errs on the side
     * of failing.
     */
    const allImportsOf = (file: string) => {
      const text = readFileSync(join(SRC, file), 'utf8');
      const specifiers = [
        /\bfrom\s+['"]([^'"]+)['"]/g,
        /^\s*import\s+['"]([^'"]+)['"]/gm,
        /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
      ].flatMap((re) => [...text.matchAll(re)].map((m) => m[1]));
      return specifiers;
    };

    /** The path under src/ a relative specifier loads, or null for a bare package name. */
    const resolveLocal = (file: string, spec: string) =>
      spec.startsWith('.') ? normalize(join(dirname(file), spec)).replace(/\\/g, '/') : null;

    /** Whether a file under src/interaction or src/engine loads the Ink UI, directly or through a bare package. */
    const loadsUi = (file: string, spec: string) => {
      const target = resolveLocal(file, spec);
      if (target !== null) return target.startsWith('ui/') || /^cli\/interactive(\.tsx?)?$/.test(target);
      return UI_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`));
    };

    /** Whether a file loads anything under src/cli/. */
    const loadsCli = (file: string, spec: string) => {
      const target = resolveLocal(file, spec);
      return target !== null && (target === 'cli' || target.startsWith('cli/'));
    };

    /** One "<file> imports <specifier>" line per import the predicate flags, across every file in the folders. */
    const offendersIn = (dirs: string[], forbidden: (file: string, spec: string) => boolean) =>
      dirs.flatMap((dir) =>
        sourcesUnder(dir).flatMap((file) =>
          allImportsOf(file)
            .filter((spec) => forbidden(file, spec))
            .map((spec) => `src/${file} imports ${spec}`),
        ),
      );

    it('keeps src/interaction and src/engine off the Ink UI: no src/ui, cli/interactive.tsx, ink or react', () => {
      expect(offendersIn(['interaction', 'engine'], loadsUi)).toEqual([]);
    });

    it('keeps src/engine off the terminal CLI: nothing under src/engine imports src/cli', () => {
      expect(offendersIn(['engine'], loadsCli)).toEqual([]);
    });
  });
});

/** One import of one file, both without their ending or `/index`: `src/autonomy/run`, `node:crypto`. */
interface Load {
  file: string;
  loads: string;
  /** Types alone, which are gone when quail runs. */
  types: boolean;
  /** The values it takes by name; `*` for all of them. */
  names: string[];
}

const moduleOf = (path: string) =>
  normalize(path)
    .replace(/\.(tsx?|js|mjs)$/, '')
    .replace(/\/index$/, '');

/** Whether a module is one of these. One that ends in `/` stands for the folder, its index and all in it. */
const isAmong = (module: string, places: readonly string[]) =>
  places.some((p) => (p.endsWith('/') ? module.startsWith(p) || `${module}/` === p : module === p));

/** Stands for a module whose path the file doesn't write out, so nobody can tell from it what is loaded. */
const NOT_WRITTEN_OUT = '(a path that is worked out)';

/** The path an expression writes out, in quotes or in backticks. */
function pathIn(e: ESTree.Expression | ESTree.Argument | undefined): string {
  if (e?.type === 'Literal' && typeof e.value === 'string') return e.value;
  if (e?.type === 'TemplateLiteral' && !e.expressions.length) return e.quasis[0].value.cooked ?? NOT_WRITTEN_OUT;
  return NOT_WRITTEN_OUT;
}

const nameIn = (n: ESTree.ModuleExportName) => (n.type === 'Literal' ? n.value : n.name);

type Loaded = Omit<Load, 'file'>;
/** Everything of a module, as `import * as all` and `import('…')` load it. */
const wholeOf = (path: string): Loaded => ({ loads: path, types: false, names: ['*'] });
const typesOf = (path: string): Loaded => ({ loads: path, types: true, names: [] });

/** What one statement takes by name. Nothing at all in its braces loads the module for its side effects. */
function namedOf(path: string, kind: string | undefined, takes: { name: string; kind?: string | null }[]): Loaded {
  if (kind === 'type') return typesOf(path);
  if (!takes.length) return wholeOf(path);
  const names = takes.filter((t) => t.kind !== 'type').map((t) => t.name);
  return { loads: path, types: !names.length, names };
}

/** What this piece of a file loads by itself, or undefined when it isn't one that loads anything. */
function loadedBy(n: ESTree.Node): Loaded | undefined {
  switch (n.type) {
    case 'ImportDeclaration':
      return namedOf(
        n.source.value,
        n.importKind,
        n.specifiers.map((s) =>
          s.type === 'ImportSpecifier' ? { name: nameIn(s.imported), kind: s.importKind } : { name: '*' },
        ),
      );
    case 'ExportNamedDeclaration': {
      const takes = n.specifiers.map((s) => ({ name: nameIn(s.local), kind: s.exportKind }));
      return n.source ? namedOf(n.source.value, n.exportKind, takes) : undefined;
    }
    case 'ExportAllDeclaration':
      return namedOf(n.source.value, n.exportKind, []);
    case 'ImportExpression':
      return wholeOf(pathIn(n.source));
    case 'CallExpression':
      return n.callee.type === 'Identifier' && n.callee.name === 'require'
        ? wholeOf(pathIn(n.arguments[0]))
        : undefined;
    case 'TSExternalModuleReference':
      return wholeOf(n.expression.value);
    case 'TSImportType':
      return typesOf(n.source.value);
    default:
      return undefined;
  }
}

/** Calls `see` for a node of a parsed file and for all inside it, in the order they stand there. */
function eachNode(value: unknown, see: (n: ESTree.Node) => void): void {
  if (typeof value !== 'object' || value === null) return;
  if ('type' in value) see(value as ESTree.Node);
  for (const inside of Object.values(value)) eachNode(inside, see);
}

/**
 * What a file loads: static imports, exports from elsewhere, imports for their side effects, `import('…')`, `require('…')`
 * and the types in `import('…').Name`. Read with a parser, since a comment between the braces hides an import from a
 * pattern. A file that can't be parsed throws. One thing isn't seen: a package from a createRequire() that has another
 * name than `require`.
 */
function loadsIn(file: string, text: string): Load[] {
  const { program, errors } = parseSync(file, text);
  if (errors.length) throw new Error(`${file} can't be parsed: ${errors[0].message}`);
  const loads: Load[] = [];
  eachNode(program, (n) => {
    const l = loadedBy(n);
    if (!l) return;
    const module = l.loads.startsWith('.') ? moduleOf(join(dirname(file), l.loads)) : l.loads;
    loads.push({ ...l, file: moduleOf(file), loads: module });
  });
  return loads;
}

describe('the assistant that acts', () => {
  const ROOT = join(SRC, '..');
  /** Every source file of the engine, the app and the page, with its text. */
  const FILES = ['src', 'electron', 'web/src'].flatMap((folder) =>
    readdirSync(join(ROOT, folder), { recursive: true, encoding: 'utf8' })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => ({ file: `${folder}/${f}`, text: readFileSync(join(ROOT, folder, f), 'utf8') })),
  );
  const LOADS = FILES.flatMap((f) => loadsIn(f.file, f.text));

  /** They work from their arguments alone, so a test can try them on anything. chance.ts comes with the words. */
  const PURE = [
    'label',
    'kinds',
    'grant',
    'decide',
    'digest',
    'record',
    'offer',
    'effect',
    'background',
    'numbers',
    'outcomes',
    'chance',
  ].map((name) => `src/autonomy/${name}`);
  const WORDS = ['src/autonomy/words', 'src/autonomy/said', 'src/autonomy/moveplan'];

  const FRONT_ENDS = ['ink/', 'react/', 'react-dom/', 'electron/', 'src/ui/', 'src/cli/', 'src/engine/'];
  const isFrontEnd = (module: string) => isAmong(module, FRONT_ENDS) || module.startsWith('ink-');

  /** The folders that work without anybody looking. A folder that isn't there yet is held to it from its first file. */
  const WITHOUT_FRONT_END = [
    'src/autonomy/',
    'src/keeper/',
    'src/background/',
    'src/initiative/',
    'src/missions/',
    'src/recall/',
    'src/live/',
    'src/teach/',
    'src/mail/',
  ];

  /** What acts, gives authority or sends, and who alone may load it. A type can do none of these, so types are free. */
  const ONLY_FROM: readonly (readonly [module: string, importers: readonly string[]])[] = [
    ['src/autonomy/perform', ['src/autonomy/run', 'src/autonomy/desk']],
    ['src/autonomy/run', ['src/autonomy/actions', 'src/autonomy/desk', 'src/keeper/']],
    [
      'src/autonomy/desk',
      [
        'src/engine/assistant',
        'src/interaction/slash/assistant',
        'src/cli/assistant',
        'electron/engine-core',
        'src/doorbell/mac',
        'src/missions/approval',
      ],
    ],
    ['src/mail/send', ['src/autonomy/perform/mail', 'src/mail/setup']],
    ['src/mail/setup', ['src/cli/mail', 'src/engine/assistant']],
    ['nodemailer/', ['src/mail/send', 'src/mail/setup']],
  ];

  /** The same for one function of a module: the module, the function, who may load it. */
  const FUNCTION_ONLY_FROM: readonly (readonly [module: string, name: string, importers: readonly string[]])[] = [
    ['src/autonomy/actions', 'createActions', ['src/modes']],
    // It wipes out what tells that the records were replaced: only the owner's Resume may.
    ['src/autonomy/epoch', 'startEpoch', ['src/autonomy/desk']],
    ['src/mail/account', 'readMailPassword', ['src/mail/imap', 'src/mail/send', 'src/mail/setup']],
    // Standing authority: a yes for all the times to come, and that quail runs at all. A pause may end by itself, and
    // only the keeper sees to that.
    ['src/store/assistant', 'addGrant', ['src/autonomy/desk']],
    ['src/store/assistant', 'startRunning', ['src/autonomy/desk']],
    ['src/store/assistant', 'endPause', ['src/keeper/']],
    // The owner's yes to one act, and their Send now: a standing yes is judged again at the claim, and these are not.
    ['src/store/assistant', 'YES', ['src/autonomy/desk']],
    ['src/store/assistant', 'SEND_NOW', ['src/autonomy/desk']],
    // A wish can wake the owner at night: only what they typed makes one, after their yes.
    ['src/store/nudges', 'addWant', ['src/initiative/watch']],
    // Each uses one of these two. A dynamic import counts as all of a module, so both have both.
    ['src/initiative/watch', 'keepWish', ['src/interaction/slash/tellmewhen', 'src/autonomy/desk']],
    ['src/initiative/watch', 'keepRead', ['src/interaction/slash/tellmewhen', 'src/autonomy/desk']],
  ];

  /**
   * The contract's rules (docs/superpowers/specs/2026-12-27-assistant/01-core.md, section 2). `catches` and `allows` are
   * made-up lines, since most of these files come later and a rule about none of them would pass whatever it said.
   */
  const RULES: {
    says: string;
    broken(l: Load): boolean;
    catches: readonly (readonly [file: string, line: string])[];
    allows: readonly (readonly [file: string, line: string])[];
  }[] = [
    {
      says: 'the pure files load only each other and node:crypto',
      broken: (l) => PURE.includes(l.file) && !l.types && ![...PURE, 'node:crypto'].includes(l.loads),
      catches: [
        ['src/autonomy/decide.ts', "import { readGrants } from '../store/assistant';"],
        ['src/autonomy/label.ts', "import { readFileSync } from 'node:fs';"],
        ['src/autonomy/offer.ts', "export * from './words';"],
        ['src/autonomy/chance.ts', "import { type Clock, now } from '../clock';"],
        ['src/autonomy/kinds.ts', 'const { readGrants } = await import(`../store/assistant`);'],
      ],
      allows: [
        ['src/autonomy/outcomes.ts', "import type { SourceName } from '../keeper/types';"],
        ['src/autonomy/outcomes.ts', "import { type SourceName, type Source } from '../keeper/types';"],
        ['src/autonomy/digest.ts', "import { createHash } from 'node:crypto';"],
        ['src/autonomy/decide.ts', "import { specOf } from './kinds';"],
        ['src/autonomy/run.ts', "import { getDb } from '../store/db';"],
      ],
    },
    {
      says: 'tools, the agent and src/llm know only the pure files, the words and (the agent) the types of actions.ts',
      broken: (l) =>
        isAmong(l.file, ['src/tools/', 'src/agent/', 'src/llm/']) &&
        isAmong(l.loads, ['src/autonomy/']) &&
        ![...PURE, ...WORDS].includes(l.loads) &&
        !(isAmong(l.file, ['src/agent/']) && l.loads === 'src/autonomy/actions' && l.types),
      catches: [
        ['src/tools/assistant/mail.ts', "import { runEffect } from '../../autonomy/run';"],
        ['src/tools/registry.ts', "import {\n  // it doesn't ask first\n  runEffect,\n} from '../autonomy/run';"],
        ['src/tools/registry.ts', "import { /* it asks; */ runEffect } from '../autonomy/run';"],
        ['src/tools/registry.ts', "const { runEffect } = await import(/* later */ '../autonomy/run');"],
        ['src/tools/registry.ts', "let run: import('../autonomy/run').Run;"],
        ['src/tools/registry.ts', "import type { Actions } from '../autonomy/actions';"],
        ['src/agent/toolrunner.ts', "import { proposeCall } from '../autonomy/actions';"],
        ['src/agent/toolrunner.ts', "import type { Desk } from '../autonomy/desk';"],
        ['src/agent/session.ts', "const { createDesk } = await import('../autonomy/desk');"],
        ['src/llm/client.ts', "import { readState } from '../autonomy/state';"],
      ],
      allows: [
        ['src/agent/toolrunner.ts', "import type { Actions } from '../autonomy/actions';"],
        ['src/tools/personal.ts', "import { whenSaid } from '../autonomy/said';"],
        ['src/llm/share.ts', "import { DATA_KINDS, type DataKind } from '../autonomy/label';"],
        ['src/modes/index.ts', "import { createActions } from '../autonomy/actions';"],
      ],
    },
    {
      says: 'a performer is loaded only by perform/index.ts and the files beside it',
      broken: (l) =>
        l.loads.startsWith('src/autonomy/perform/') && !l.types && !isAmong(l.file, ['src/autonomy/perform/']),
      catches: [
        ['src/autonomy/run.ts', "import { mailPerformer } from './perform/mail';"],
        ['src/tools/assistant/mail.ts', "import '../../autonomy/perform/mail';"],
      ],
      allows: [
        ['src/autonomy/perform/index.ts', "import { mailPerformer } from './mail';"],
        ['src/autonomy/perform/apple.ts', "import { ADD_EVENT } from './applescript';"],
      ],
    },
    {
      says: 'what acts, gives authority or sends is loaded only by the few files named for it',
      broken: (l) =>
        !l.types && ONLY_FROM.some(([module, from]) => isAmong(l.loads, [module]) && !isAmong(l.file, from)),
      catches: [
        ['src/autonomy/actions.ts', "import { performerOf } from './perform';"],
        ['src/keeper/keeper.ts', "import { performerOf } from '../autonomy/perform/index';"],
        ['src/background/run.ts', "import { runEffect } from '../autonomy/run';"],
        ['src/engine/hub.ts', "import { createDesk } from '../autonomy/desk';"],
        ['src/web/doorbell.ts', "import { createDesk } from '../autonomy/desk';"],
        ['src/tools/assistant/assistant.ts', "import { sendMail } from '../../mail/send';"],
        ['src/mail/imap.ts', "import { sendMail } from './send';"],
        ['src/web/routes.ts', "import { setUpMail } from '../mail/setup';"],
        ['src/background/digest.ts', "import nodemailer from 'nodemailer';"],
        ['src/mail/imap.ts', "import SMTPConnection from 'nodemailer/lib/smtp-connection';"],
        ['src/mail/imap.ts', "const nodemailer = require('nodemailer');"],
        ['src/mail/imap.ts', "import nodemailer = require('nodemailer');"],
      ],
      allows: [
        ['src/autonomy/desk.ts', "import { performerOf } from './perform/index';"],
        ['src/keeper/keeper.ts', "import { runEffect } from '../autonomy/run';"],
        ['electron/engine-core.ts', "import { createDesk } from '../src/autonomy/desk';"],
        ['src/engine/hub.ts', "import type { Surface } from '../autonomy/desk';"],
        ['src/autonomy/perform/mail.ts', "import { sendMail } from '../../mail/send';"],
        ['src/cli/mail.ts', "import { setUpMail } from '../mail/setup';"],
      ],
    },
    {
      says: 'who makes the actions of a session, reads the mail password, says yes for the owner, makes a wish of theirs, or says that quail runs or that its records are whole',
      broken: (l) =>
        FUNCTION_ONLY_FROM.some(
          ([module, name, from]) =>
            (l.names.includes(name) || (l.loads === module && l.names.includes('*'))) && !isAmong(l.file, from),
        ),
      catches: [
        ['src/background/run.ts', "import { createActions } from '../autonomy/actions';"],
        ['src/modes/background.ts', "import { createActions as make } from '../autonomy/actions';"],
        [
          'src/background/run.ts',
          "import {\n  // made here for the run\n  createActions,\n} from '../autonomy/actions';",
        ],
        ['src/background/run.ts', "import { 'createActions' as make } from '../autonomy/actions';"],
        ['src/doctor/index.ts', "import { readAccount, readMailPassword } from '../mail/account';"],
        ['src/cli/mail.ts', "import * as account from '../mail/account';"],
        ['src/mail/index.ts', "export { readMailPassword } from './account';"],
        ['src/keeper/keeper.ts', "import { addGrant } from '../store/assistant';"],
        ['src/tools/assistant/assistant.ts', "import { addGrant as add, readGrants } from '../../store/assistant';"],
        ['src/keeper/keeper.ts', "import { endPause, startRunning } from '../store/assistant';"],
        ['src/keeper/keeper.ts', "import { checkEpoch, startEpoch } from '../autonomy/epoch';"],
        ['src/autonomy/state.ts', "import { startRunning } from '../store/assistant';"],
        ['src/web/routes.ts', "import { endPause } from '../store/assistant';"],
        ['src/engine/assistant.ts', "import * as store from '../store/assistant';"],
        ['src/autonomy/actions.ts', "import { proposeRow, YES } from '../store/assistant';"],
        ['src/keeper/pass.ts', "import { SEND_NOW as SOONER } from '../store/assistant';"],
        ['src/tools/assistant/later.ts', "import { addWant } from '../../store/nudges';"],
        ['src/initiative/wants.ts', "import { addWant as add, openWants } from '../store/nudges';"],
        ['src/engine/host.ts', "const { addWant } = await import('../store/nudges');"],
        ['src/tools/assistant/assistant.ts', "import { keepRead } from '../../initiative/watch';"],
        ['src/engine/assistant.ts', "const { keepWish } = await import('../initiative/watch');"],
      ],
      allows: [
        ['src/modes/index.ts', "import { createActions } from '../autonomy/actions';"],
        ['src/doctor/index.ts', "import { readAccount } from '../mail/account';"],
        ['src/mail/imap.ts', "import { readMailPassword } from './account';"],
        ['src/autonomy/desk.ts', "import { addGrant, SEND_NOW, startRunning, YES } from '../store/assistant';"],
        ['src/autonomy/desk.ts', "import { startEpoch } from './epoch';"],
        ['src/initiative/watch.ts', "import { addWant, openWants } from '../store/nudges';"],
        ['src/interaction/slash/tellmewhen.ts', "const { keepWish } = await import('../../initiative/watch');"],
        ['src/autonomy/desk.ts', "import { endWish, keepRead } from '../initiative/watch';"],
        ['src/initiative/look.ts', "import { openWants } from '../store/nudges';"],
        ['src/keeper/keeper.ts', "import { checkEpoch } from '../autonomy/epoch';"],
        ['src/keeper/keeper.ts', "import { endPause, NEXT_JOB, stopRunning } from '../store/assistant';"],
        ['src/autonomy/actions.ts', "import { readGrants, stopRunning, worldNow } from '../store/assistant';"],
      ],
    },
    {
      says: 'what works without anybody looking knows no Ink, React, src/ui, src/cli, src/engine or electron',
      broken: (l) => isAmong(l.file, WITHOUT_FRONT_END) && isFrontEnd(l.loads),
      catches: [
        ['src/autonomy/desk.ts', "import type { Frame } from '../engine/protocol/frames';"],
        ['src/keeper/keeper.ts', "import { powerMonitor } from 'electron';"],
        ['src/background/run.ts', "import { runCli } from '../cli';"],
        ['src/initiative/words.ts', "import { Text } from 'ink';"],
        ['src/missions/view.ts', "import { jsx } from 'react/jsx-runtime';"],
        ['src/missions/view.ts', "import { createRoot } from 'react-dom/client';"],
        ['src/recall/source.ts', "import Spinner from 'ink-spinner';"],
        ['src/live/talk.ts', "import { hub } from '../engine/hub';"],
        ['src/teach/words.ts', "import { theme } from '../ui/theme';"],
        ['src/mail/setup.ts', "import { ask } from '../cli/prompt';"],
        ['src/keeper/presence.ts', "import { presence } from '../../electron/presence';"],
      ],
      allows: [
        ['src/autonomy/desk.ts', "import type { AssistantView } from '../interaction/assistant';"],
        ['src/engine/assistant.ts', "import { hub } from './hub';"],
      ],
    },
    {
      says: 'the agent and the modes know nothing of the keeper or of background runs',
      broken: (l) =>
        isAmong(l.file, ['src/agent/', 'src/modes/']) && isAmong(l.loads, ['src/keeper/', 'src/background/']),
      catches: [
        ['src/agent/session.ts', "import type { Presence } from '../keeper/types';"],
        ['src/modes/index.ts', "import { runBackground } from '../background/run';"],
      ],
      allows: [['src/agent/background.ts', "import type { BackgroundHost } from '../autonomy/background';"]],
    },
    {
      says: 'src/interaction/assistant.ts loads types only, so the page can bundle it',
      broken: (l) => l.file === 'src/interaction/assistant' && !l.types,
      catches: [['src/interaction/assistant.ts', "import { NUMBERS } from '../autonomy/numbers';"]],
      allows: [['src/interaction/assistant.ts', "import type { EffectShown } from '../autonomy/effect';"]],
    },
    {
      says: 'quail on the web knows the shape of a card, not the keeper or the Mac’s side of the doorbell',
      broken: (l) =>
        isAmong(l.file, ['src/web/']) &&
        isAmong(l.loads, ['src/doorbell/', 'src/keeper/']) &&
        l.loads !== 'src/doorbell/types',
      catches: [
        ['src/web/doorbell.ts', "import { macDoorbell } from '../doorbell/mac';"],
        ['src/web/push.ts', "import type { Presence } from '../keeper/types';"],
      ],
      allows: [['src/web/doorbell.ts', "import { type Posted, signedText } from '../doorbell/types';"]],
    },
    {
      says: 'live voice knows of src/autonomy only the labels, and no tool and no table',
      broken: (l) =>
        isAmong(l.file, ['src/live/']) &&
        isAmong(l.loads, ['src/autonomy/', 'src/tools/', 'src/store/']) &&
        l.loads !== 'src/autonomy/label',
      catches: [
        ['src/live/talk.ts', "import { decide } from '../autonomy/decide';"],
        ['src/live/steps.ts', "import type { ToolDef } from '../tools/registry';"],
        ['src/live/limits.ts', "import { getDb } from '../store/db';"],
      ],
      allows: [['src/live/talk.ts', "import { OWNER_SAID } from '../autonomy/label';"]],
    },
  ];

  describe.each(RULES)('$says', ({ broken, catches, allows }) => {
    it('holds in quail', () => {
      expect(LOADS.filter(broken).map((l) => `${l.file} loads ${l.loads}`)).toEqual([]);
    });

    it('notices a line that breaks it, and no other', () => {
      const breaks = ([file, line]: readonly [string, string]) => loadsIn(file, line).some(broken);
      expect(catches.filter((example) => !breaks(example))).toEqual([]);
      expect(allows.filter(breaks)).toEqual([]);
    });
  });

  it('reads every folder and every way to import', () => {
    for (const file of ['src/autonomy/decide', 'src/web/server', 'electron/engine-core', 'web/src/main'])
      expect(
        LOADS.some((l) => l.file === file),
        file,
      ).toBe(true);
    const several = [
      "import {\n  type A,\n  b as c, // it doesn't matter; not here\n} from './b';",
      "import D, { d } from '../d/index';",
      "export type { E } from './e';",
      "export { f as g, type F } from './f';",
      "import './g';",
      "import {} from './h';",
      "export * as i from './i';",
      "// import { j } from './j';",
      'const k = await import(`./k`);',
    ].join('\n');
    const load = (loads: string, names: string[]) => ({ file: 'src/a', loads, types: !names.length, names });
    expect(loadsIn('src/a/index.ts', several)).toEqual([
      load('src/a/b', ['b']),
      load('src/d', ['*', 'd']),
      load('src/a/e', []),
      load('src/a/f', ['f']),
      load('src/a/g', ['*']),
      load('src/a/h', ['*']),
      load('src/a/i', ['*']),
      load('src/a/k', ['*']),
    ]);
    expect(() => loadsIn('src/a.ts', "import { from './b';")).toThrow("src/a.ts can't be parsed");
  });

  it('can tell from a file what it loads: only the flowchart drawer and the terminal emulator have a path that is worked out', () => {
    const workedOut = (loads: readonly Load[]) => loads.filter((l) => l.loads === NOT_WRITTEN_OUT).map((l) => l.file);
    // The drawer retries at an address of its own after a failed load (web/src/flowchart/load.ts).
    expect(workedOut(LOADS)).toEqual(['web/src/flowchart/load', 'web/src/views/Terminal']);
    expect(workedOut(loadsIn('src/a.ts', "await import('./autonomy/' + name);"))).toEqual(['src/a']);
    expect(workedOut(loadsIn('src/a.ts', 'await import(`./autonomy/${name}`);'))).toEqual(['src/a']);
  });

  it('has one module that the database loads and that loads it back: with a second, the bundled quail never starts', () => {
    const reached = (from: string) => {
      const seen = new Set<string>();
      const visit = (module: string) => {
        if (seen.has(module)) return;
        seen.add(module);
        for (const l of LOADS) if (l.file === module && !l.types) visit(l.loads);
      };
      visit(from);
      return seen;
    };
    const db = 'src/store/db';
    const back = [...reached(db)].filter((module) => module !== db && reached(module).has(db));
    expect(back).toEqual(['src/store/memory']);
  });

  describe('standing authority', () => {
    /**
     * SQL that gives some, and the files it may stand in: the store has every statement on its tables, the desk uses
     * these, and the keeper the last when a pause is over. Who may load them from the store is a row in
     * FUNCTION_ONLY_FROM. A row whose name is a parameter isn't seen: the store's putStateRow refuses this one.
     */
    const GIVES: readonly (readonly [what: string, sql: RegExp, files: readonly string[]])[] = [
      ['a standing yes', /\binto\s+grants\b/i, ['src/store/assistant', 'src/autonomy/desk']],
      [
        'more into a standing yes', // to end one is free: that only ever makes quail ask
        /\bupdate\s+(?:or\s+\w+\s+)?grants\s+set\b(?:(?!\bwhere\b)[^;`])*?\b(?:(?:kind|scope|reads_from|may_tell|mission|per_day|expires)\s*=|ended\s*=\s*null\b)/i,
        ['src/store/assistant', 'src/autonomy/desk'],
      ],
      [
        'that quail is running',
        /\binto\s+assistant_state\b[^;`]*'running'/i,
        ['src/store/assistant', 'src/autonomy/desk', 'src/keeper/'],
      ],
    ];
    const giving = (files: readonly { file: string; text: string }[]) =>
      GIVES.flatMap(([what, sql, allowed]) =>
        files
          .filter((f) => sql.test(f.text) && !isAmong(moduleOf(f.file), allowed))
          .map((f) => `${f.file} writes ${what}`),
      );

    it('is written in the store and the desk alone, and by the keeper when a pause is over', () => {
      expect(giving(FILES)).toEqual([]);
      const grant = 'db.prepare(`INSERT INTO grants (kind, scope) VALUES (?, ?)`).run(kind, scope);';
      const runs = "db.exec(`INSERT OR REPLACE INTO assistant_state (name, value)\n  VALUES ('running', '1')`);";
      const by = (file: string, text: string) => giving([{ file, text }]);
      expect(by('src/keeper/keeper.ts', grant)).toEqual(['src/keeper/keeper.ts writes a standing yes']);
      expect(by('src/tools/assistant/assistant.ts', grant)).toHaveLength(1);
      for (const set of ['expires = ?', "ended_why = NULL, may_tell = '[]'", 'per_day=9', 'ended = NULL'])
        expect(by('src/keeper/keeper.ts', `db.prepare('UPDATE grants SET ${set} WHERE id = ?')`), set).toEqual([
          'src/keeper/keeper.ts writes more into a standing yes',
        ]);
      const ends = "db.prepare('UPDATE grants SET ended = ?, ended_why = ? WHERE ended = NULL OR expires = 0');";
      expect(by('src/autonomy/epoch.ts', ends)).toEqual([]);
      expect(by('src/web/routes.ts', runs)).toEqual(['src/web/routes.ts writes that quail is running']);
      expect(by('src/autonomy/state.ts', runs)).toHaveLength(1);
      expect(by('src/autonomy/desk.ts', grant + runs)).toEqual([]);
      expect(by('src/store/assistant.ts', grant + runs)).toEqual([]);
      expect(by('src/keeper/keeper.ts', runs)).toEqual([]);
      const reads = "SELECT 1 FROM assistant_state WHERE name = 'running'; SELECT * FROM grants;";
      const notes = "INSERT INTO assistant_state (name, value) VALUES ('recording:live', '1');";
      expect(by('src/autonomy/state.ts', reads + notes)).toEqual([]);
    });
  });

  describe('the doors to a model', () => {
    /** An address or a client that takes words to a model. */
    const POSTS = /\/chat\/completions|\/embeddings\b|\/api\/(?:chat|generate|embed)\b|\bnew Ollama\(/;
    const IMAGES = 'src/tools/imagegen';
    /** It posts an empty prompt to Ollama on this Mac, which loads a model. */
    const LOADS_A_MODEL = 'src/models/profile';

    it('are src/llm and the picture tool, and nothing else posts to one', () => {
      const posting = FILES.filter((f) => POSTS.test(f.text)).map((f) => moduleOf(f.file));
      expect(posting).toContain('src/llm/openai');
      expect(posting.filter((f) => !isAmong(f, ['src/llm/'])).sort()).toEqual([LOADS_A_MODEL, IMAGES]);
    });

    /** The doors that don't ask what may leave the Mac, once anything does. */
    const openDoors = (loads: readonly Load[]) =>
      loads.some((l) => l.names.includes('keptBack'))
        ? ['src/llm/client', IMAGES].filter(
            (door) => !loads.some((l) => l.file === door && l.loads === 'src/llm/share' && !l.types),
          )
        : [];

    it('both ask what may leave the Mac, from the day one of them does', () => {
      expect(openDoors(LOADS)).toEqual([]);
      const client = loadsIn('src/llm/client.ts', "import { KeptBack, keptBack } from './share';");
      const images = loadsIn('src/tools/imagegen.ts', "import { keptBack } from '../llm/share';");
      expect(openDoors(client)).toEqual([IMAGES]);
      expect(openDoors(images)).toEqual(['src/llm/client']);
      const typesAlone = loadsIn('src/llm/client.ts', "import type { Carried } from './share';");
      expect(openDoors([...typesAlone, ...images])).toEqual(['src/llm/client']);
      expect(openDoors([...client, ...images])).toEqual([]);
    });
  });
});
