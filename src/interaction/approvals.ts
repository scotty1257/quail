import type { ApprovalRequest } from '../agent/events';

/**
 * How long after an approval appears before a key can answer it, in the terminal and on the page. Someone typing their
 * next message while the model works can't stop in time when it pops up; ~150 ms covers the keys already on their way.
 */
export const APPROVAL_GRACE_MS = 150;

/**
 * The verb each tool shows in the UI ("Edit", "Run"). It lives outside src/ui so a module that isn't UI can name a
 * tool; theme.ts re-exports it, so UI modules keep their import.
 */
export const toolVerb: Record<string, string> = {
  read_file: 'Read',
  list_dir: 'List',
  grep: 'Search',
  edit_file: 'Edit',
  write_file: 'Write',
  run_command: 'Run',
  web_search: 'Web search',
  fetch_url: 'Fetch',
  browser: 'Browser',
  memory: 'Memory',
  notes: 'Notes',
  todos: 'Todos',
  now: 'Clock',
  plan: 'Plan',
  exit_plan: 'Plan',
  task: 'Agent',
  jobs: 'Jobs',
  check: 'Check',
  calculate: 'Calculate',
  graph: 'Graph',
  location: 'Locate',
  places: 'Places',
  route: 'Route',
  weather: 'Weather',
  quote: 'Quote',
  company: 'Company',
  generate_image: 'Image',
  ask_user: 'Ask',
  ask_expert: 'Expert',
};

/** Whether what the user is asked to allow is a command that goes on after its call, until they stop it (/jobs). */
export const keepsRunning = (req: { tool: { name: string }; args: Record<string, unknown> }): boolean =>
  req.tool.name === 'run_command' && !!req.args.background;

/**
 * An answer the approval box lists. 'feedback' and 'edit' open a text box first; 'no' (Esc) is always accepted and is
 * never listed. 'pick' and 'picks' are a question's alone (ask_user): the option the user chose, or the ones they
 * ticked when it takes several. Neither is ever a grant.
 */
export type ChoiceAnswer = 'yes' | 'always' | 'project' | 'feedback' | 'edit' | 'pick' | 'picks';

export interface ApprovalChoice {
  /** Never a question's: it lists its own options, and approvalChoices gives it no choices at all. */
  answer: Exclude<ChoiceAnswer, 'pick' | 'picks'>;
  /** The answer as one line of plain text, as every surface can show it. */
  label: string;
  /**
   * The label cut around the command it names (before, command, after), for a surface that sets the command apart
   * in italic. Carried apart from the label so no surface has to find the command in it: the same words can come
   * earlier in the sentence.
   */
  parts?: readonly [before: string, command: string, after: string];
}

/** The parts of an approval request that decide which answers it offers. */
export type ChoiceRequest = Pick<ApprovalRequest, 'args' | 'reason' | 'rule' | 'sandboxBlocked' | 'question'> & {
  tool: { name: string };
};

/**
 * The answers the terminal and the Mac helper both offer for a request, in display order. They must match exactly, so
 * a helper never offers a grant the terminal would not. A request with a reason (dangerous, a secret read, network
 * after a secret) never gets an "always" or a project-wide rule, because quail asks again for each one. A command's
 * "always" names the command it would allow, so a command with no rule to offer gets none. A question (ask_user)
 * gets none at all: what it lists are its own options, and none of them grants anything.
 */
export function approvalChoices(req: ChoiceRequest): ApprovalChoice[] {
  if (req.question) return [];
  if (req.sandboxBlocked) return sandboxChoices(req.sandboxBlocked.prefix);
  if (req.tool.name === 'exit_plan') return planChoices();
  return normalChoices(req);
}

/**
 * The answer names the helper accepts for this request: the listed ones plus 'no', which Esc sends and which every
 * request accepts. A question accepts a pick (or ticks, when it takes several: one or the other, never both), the
 * user's own words and 'no' (a skip), and never a yes: checked first, so no other field of the request can make a
 * question offer a grant.
 */
export function acceptedAnswers(req: ChoiceRequest): Array<ChoiceAnswer | 'no'> {
  if (req.question) return [req.question.multiple ? 'picks' : 'pick', 'feedback', 'no'];
  return [...approvalChoices(req).map((c) => c.answer), 'no'];
}

/**
 * After the sandbox blocks a command: "always" remembers its prefix only when there is one (a taint leaves none),
 * and names it as the other answers name a command.
 */
function sandboxChoices(prefix: string | undefined): ApprovalChoice[] {
  return [
    { label: 'Yes', answer: 'yes' },
    ...(prefix ? [naming('always', "Yes, and don't ask again for commands starting ", prefix, ' this session')] : []),
    { label: 'No, tell quail what to do instead', answer: 'feedback' },
  ];
}

/** The plan approval: "always" here means approve and switch to auto mode. */
function planChoices(): ApprovalChoice[] {
  return [
    { label: 'Yes, and auto-approve edits', answer: 'always' },
    { label: 'Yes, but ask before each edit and command', answer: 'yes' },
    { label: 'No, keep planning — tell quail what to change', answer: 'feedback' },
  ];
}

/**
 * What a session answer grants for each tool, in words: the session remembers the whole tool (src/agent/session.ts),
 * so the words name every call of it. run_command is not here: its session answer names the command instead.
 */
const SESSION_GRANT: Record<string, string> = {
  edit_file: 'file edits',
  write_file: 'whole-file writes',
  web_search: 'web searches',
  fetch_url: 'URL fetches',
  screen: 'actions in apps',
  browser: 'opening web pages',
  location: 'location lookups',
  places: 'place searches',
  route: 'route lookups',
  weather: 'weather lookups',
  now: 'time lookups',
  quote: 'quote lookups',
  company: 'company lookups',
  generate_image: 'image generation',
  ask_expert: 'questions to the expert',
  // A call that changes something there always asks (EffectDraft.asks), so what this allows is to add one.
  reminders: 'reminders and events',
  notes: 'notes',
};

/**
 * The command a run_command rule stands for, in the words an answer names it by: the subcommand rule
 * `run_command(npm test*)` is `npm test`, and the exact rule `run_command(rm \*.log)` is `rm *.log`. Undefined for
 * any other rule.
 */
export function ruleCommand(rule: string): string | undefined {
  const glob = /^run_command\((.*)\)$/s.exec(rule)?.[1];
  if (glob === undefined) return undefined;
  let words = '';
  for (let i = 0; i < glob.length; i++) {
    const next = glob[i + 1];
    if (glob[i] === '\\' && next !== undefined && '*?\\'.includes(next)) words += glob[++i];
    // A last `*` that isn't escaped is the "and whatever follows" of a subcommand rule, not part of the command.
    else if (glob[i] !== '*' || i < glob.length - 1) words += glob[i];
  }
  return words;
}

/** A choice whose label names a command, with the command marked for the surfaces that set it apart. */
function naming(answer: ApprovalChoice['answer'], before: string, command: string, after: string): ApprovalChoice {
  return { answer, label: `${before}${command}${after}`, parts: [before, command, after] };
}

/**
 * The answer that stops asking for the rest of the session. For run_command it names the command pattern the project
 * answer offers, which is all the session remembers, so a command with no pattern (no rule) gets none: it couldn't say
 * what it would allow. Any other tool's names what it grants, the whole tool.
 */
function sessionChoice(req: ChoiceRequest): ApprovalChoice | undefined {
  if (req.tool.name === 'run_command') {
    const command = req.rule && ruleCommand(req.rule);
    return command ? naming('always', "Yes, and don't ask again for ", command, ' this session') : undefined;
  }
  const grant = SESSION_GRANT[req.tool.name] ?? `calls to ${req.tool.name}`;
  return { label: `Yes, and don't ask again for ${grant} this session`, answer: 'always' };
}

/** The answer that saves a rule for this project: a command's words for run_command, the rule itself otherwise. */
function projectChoice(rule: string): ApprovalChoice {
  const command = ruleCommand(rule);
  if (command) return naming('project', 'Yes, and always allow ', command, ' in this project');
  return { label: `Yes, and always allow ${rule} in this project`, answer: 'project' };
}

/**
 * Everything else, each kind together: the yeses (once, this session, always in this project), then Edit, then the
 * nos (the note here, and Esc's No, which the page and the helper list last). Only a command the user can edit offers
 * 'edit', and only a request without a reason gets a grant.
 */
function normalChoices(req: ChoiceRequest): ApprovalChoice[] {
  const canEdit = req.tool.name === 'run_command' && typeof req.args.command === 'string' && !req.sandboxBlocked;
  const session = req.reason ? undefined : sessionChoice(req);
  return [
    { label: 'Yes', answer: 'yes' },
    ...(session ? [session] : []),
    ...(req.rule && !req.reason ? [projectChoice(req.rule)] : []),
    ...(canEdit ? [{ label: 'Edit the command first', answer: 'edit' as const }] : []),
    { label: 'No, tell quail what to do instead', answer: 'feedback' },
  ];
}
