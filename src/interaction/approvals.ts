import type { ApprovalRequest } from '../agent/events';

/**
 * The verb each tool shows in the UI ("Edit", "Run"). Moved here from src/ui/theme.ts so the approval answers can name
 * a tool without importing the UI; theme.ts re-exports it, so UI modules keep their import.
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
  location: 'Locate',
  places: 'Places',
  route: 'Route',
  weather: 'Weather',
};

/**
 * An answer the approval box lists. 'feedback' and 'edit' open a text box first; 'no' (Esc) is always accepted and is
 * never listed.
 */
export type ChoiceAnswer = 'yes' | 'always' | 'project' | 'feedback' | 'edit';

export interface ApprovalChoice {
  answer: ChoiceAnswer;
  label: string;
}

/** The parts of an approval request that decide which answers it offers. */
export type ChoiceRequest = Pick<ApprovalRequest, 'args' | 'reason' | 'rule' | 'sandboxBlocked'> & {
  tool: { name: string };
};

/**
 * The answers the terminal and the Mac helper both offer for a request, in display order. They must match exactly, so
 * a helper never offers a grant the terminal would not. A request with a reason (dangerous, a secret read, network
 * after a secret) never gets an "always" or a project-wide rule, because quail asks again for each one.
 */
export function approvalChoices(req: ChoiceRequest): ApprovalChoice[] {
  if (req.sandboxBlocked) return sandboxChoices(req.sandboxBlocked.prefix);
  if (req.tool.name === 'exit_plan') return planChoices();
  return normalChoices(req);
}

/**
 * The answer names the helper accepts for this request: the listed ones plus 'no', which Esc sends and which every
 * request accepts.
 */
export function acceptedAnswers(req: ChoiceRequest): Array<ChoiceAnswer | 'no'> {
  return [...approvalChoices(req).map((c) => c.answer), 'no'];
}

/** After the sandbox blocks a command: "always" remembers its prefix only when there is one (a taint leaves none). */
function sandboxChoices(prefix: string | undefined): ApprovalChoice[] {
  return [
    { label: 'Yes', answer: 'yes' },
    ...(prefix
      ? [
          {
            label: `Yes, and don't ask again for commands starting \`${prefix}\` this session`,
            answer: 'always' as const,
          },
        ]
      : []),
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

/** Everything else. Only a command the user can edit offers 'edit', and only a request without a reason gets a grant. */
function normalChoices(req: ChoiceRequest): ApprovalChoice[] {
  const verb = toolVerb[req.tool.name] ?? req.tool.name;
  const canEdit = req.tool.name === 'run_command' && typeof req.args.command === 'string' && !req.sandboxBlocked;
  return [
    { label: 'Yes', answer: 'yes' },
    ...(canEdit ? [{ label: 'Edit the command first', answer: 'edit' as const }] : []),
    ...(req.reason
      ? []
      : [{ label: `Yes, and don't ask again for ${verb.toLowerCase()} this session`, answer: 'always' as const }]),
    ...(req.rule && !req.reason
      ? [{ label: `Yes, and always allow ${req.rule} in this project`, answer: 'project' as const }]
      : []),
    { label: 'No, tell quail what to do instead', answer: 'feedback' },
  ];
}
