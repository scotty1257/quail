import type { CalendarInterval } from './when';

/**
 * The file that tells launchd when to start a schedule. It holds the program and the schedule's number, never the
 * prompt: that stays in quail's database, which only quail reads.
 */

/** What goes in one. */
export interface AgentFile {
  label: string;
  /** The program and its arguments, by absolute path. */
  program: string[];
  /** Where the tools and quail's own folders are: launchd passes on nothing of the shell. */
  env: Record<string, string>;
  /** The folder it starts in. */
  folder: string;
  /** Where what it prints goes. */
  log: string;
  /** When launchd starts it. None: only at login, which `atLogin` asks for. */
  intervals: CalendarInterval[];
  /** It is started when the owner logs in (RunAtLoad). */
  atLogin?: true;
}

/** XML 1.0 has no way to write these, and none belongs in a path. */
const CONTROL = /[\u0000-\u001f\u007f]/;

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

function escaped(text: string): string {
  if (CONTROL.test(text))
    throw new Error(`macOS can't be told about ${JSON.stringify(text)}: it has a control character in it.`);
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]);
}

const string = (text: string) => `<string>${escaped(text)}</string>`;
const integer = (n: number) => `<integer>${n}</integer>`;
const array = (items: string[]) => `<array>\n${items.join('\n')}\n</array>`;
const dict = (entries: [string, string][]) =>
  `<dict>\n${entries.map(([key, value]) => `<key>${escaped(key)}</key>\n${value}`).join('\n')}\n</dict>`;

const intervalDict = (interval: CalendarInterval) =>
  dict(Object.entries(interval).map(([key, value]) => [key, integer(value)]));

/** StartCalendarInterval, which a file with no time of its own leaves out. */
function calendarEntry(intervals: CalendarInterval[]): [string, string][] {
  if (intervals.length === 0) return [];
  return [
    ['StartCalendarInterval', intervals.length === 1 ? intervalDict(intervals[0]) : array(intervals.map(intervalDict))],
  ];
}

/**
 * The plist's text. ProcessType is Interactive, which means no limits: a run may start llama-server, which goes on
 * after it and serves the owner's next conversation. Started by a Background or a Standard job, the server would be
 * held back as one for as long as it runs.
 */
export function agentPlist(a: AgentFile): string {
  const body = dict([
    ['Label', string(a.label)],
    ['ProgramArguments', array(a.program.map(string))],
    ['EnvironmentVariables', dict(Object.entries(a.env).map(([name, value]) => [name, string(value)]))],
    ['WorkingDirectory', string(a.folder)],
    ...calendarEntry(a.intervals),
    ...(a.atLogin ? [['RunAtLoad', '<true/>'] as [string, string]] : []),
    ['StandardOutPath', string(a.log)],
    ['StandardErrorPath', string(a.log)],
    ['ProcessType', string('Interactive')],
  ]);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    body,
    '</plist>',
    '',
  ].join('\n');
}

const CHARACTERS = new Map(Object.entries(ENTITIES).map(([character, entity]) => [entity, character]));
const unescaped = (text: string) =>
  text.replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => CHARACTERS.get(entity) ?? entity);

/** The program and arguments of a file agentPlist wrote; empty for one that isn't its own. */
export function programIn(plist: string): string[] {
  const list = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '';
  return [...list.matchAll(/<string>([^<]*)<\/string>/g)].map(([, text]) => unescaped(text));
}

/** The log a file agentPlist wrote names, which says whose data folder the schedule is in. */
export function logIn(plist: string): string | undefined {
  const text = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1];
  return text === undefined ? undefined : unescaped(text);
}
