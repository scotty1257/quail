import type { Session } from './agent/session';
import {
  type AppLine,
  appleProblem,
  bringing,
  FROM_THE_APPS,
  listReminders,
  REMINDERS_SHOWN,
  todaysEvents,
} from './apple';
import { type DataKind, join, type Label } from './autonomy/label';
import { nowString } from './clock';
import { type Config, routeModel } from './config';
import { keptFrom } from './llm/client';
import { keptBack } from './llm/share';
import { todosCounted, todosForChat } from './store/assistant';
import { tellable } from './tools/leftout';
import { imperial } from './tools/location/units';
import { firstLines } from './util/count';
import { USER_AGENT } from './util/http';
import { chatCarries } from './util/llm';

/** wttr.in's forecast (the fields the briefing uses), each temperature in both units. */
type Forecast = {
  current_condition: {
    temp_C: string;
    temp_F: string;
    FeelsLikeC: string;
    FeelsLikeF: string;
    weatherDesc: { value: string }[];
  }[];
  weather: {
    maxtempC: string;
    maxtempF: string;
    mintempC: string;
    mintempF: string;
    hourly: { chanceofrain?: string }[];
  }[];
};

/** The weather now and today, in the units the weather tool uses. Throws when the lookup fails. */
async function weather(location: string): Promise<string> {
  const r = await fetch(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const forecast = (await r.json()) as Forecast;
  const now = forecast.current_condition[0];
  const day = forecast.weather[0];
  const [deg, temp, feels, low, high] = imperial()
    ? ['°F', now.temp_F, now.FeelsLikeF, day.mintempF, day.maxtempF]
    : ['°C', now.temp_C, now.FeelsLikeC, day.mintempC, day.maxtempC];
  const chances = day.hourly.flatMap((h) => (h.chanceofrain ? [Number(h.chanceofrain)] : []));
  const rain = chances.length ? `, up to ${Math.max(...chances)}% chance of rain` : '';
  return `${now.weatherDesc[0]?.value ?? ''}, ${temp}${deg} (feels ${feels}${deg}); today ${low}–${high}${deg}${rain}`;
}

async function weatherSection(location: string): Promise<string> {
  if (!location) return '(No location configured for weather.)';
  try {
    return `Weather in ${location}: ${await weather(location)}`;
  } catch {
    return `Weather in ${location}: not checked. The weather lookup failed.`;
  }
}

/** The open to-dos, but only the number of those that can hold the words of a stranger. */
function todoLines(): string[] {
  const todos = todosForChat();
  const named = todos.named.map((t) => `- ${t.text}${t.due ? ` (due ${t.due})` : ''}`);
  const lines = [...named, ...todosCounted(todos).map((line) => `- ${line}`)];
  return lines.length ? lines : ['- none'];
}

/** The conversation a briefing is for. */
type BriefedSession = Pick<Session, 'model' | 'labels'>;

/** Who a briefing is for: undefined, written out, for no conversation, when nobody knows whose model reads it. */
interface Briefed {
  c: Config;
  asks: BriefedSession | undefined;
}

/** The kinds of the owner's data in what has this label that the model of a briefing may not have. */
async function keptFromBriefing({ c, asks }: Briefed, label: Label): Promise<DataKind[]> {
  const carries = chatCarries(c, label);
  return asks ? keptFrom(c.host, routeModel(c, asks.model), carries) : keptBack(false, carries);
}

/**
 * What an Apple app has under a title, or why it couldn't be read, so the briefing can say what it doesn't know. What
 * quail put there can hold the mail that led to it, and the conversation then holds it too.
 */
async function appleSection(
  by: Briefed,
  { app, title, one, none }: { app: string; title: string; one: string; none: string },
  read: Promise<AppLine[]>,
): Promise<string> {
  try {
    const items = await read;
    const kept = await keptFromBriefing(by, join(FROM_THE_APPS, ...items.map(({ label }) => label)));
    const reader = { mayRead: (kind: DataKind) => !kept.includes(kind), model: by.asks?.model };
    const { told, leftOut } = tellable(items, reader, one);
    by.asks?.labels.note(bringing(told.slice(0, REMINDERS_SHOWN)));
    const shown = firstLines(
      told.map(({ line }) => line),
      REMINDERS_SHOWN,
      'item',
    );
    const lines = [...shown, ...leftOut];
    return `${title}:\n${(lines.length ? lines : [none]).map((line) => `- ${line}`).join('\n')}`;
  } catch (e) {
    return `${title}: not checked. ${appleProblem(app, e)}`;
  }
}

/**
 * Today's events and the open reminders, each under its title, for the conversation that asks for them, which then holds
 * them. Once the owner doesn't share their calendar (`[share] calendar`), only a model on this Mac gets them.
 */
async function agendaFor(by: Briefed): Promise<string[]> {
  if ((await keptFromBriefing(by, FROM_THE_APPS)).length)
    return ['Calendar and Apple Reminders: not checked. They are kept on this Mac, as set under Sharing.'];
  by.asks?.labels.note(FROM_THE_APPS);
  const calendar = { app: 'Calendar', title: 'Calendar today', one: 'event', none: 'nothing scheduled' };
  const reminders = { app: 'Reminders', title: 'Apple Reminders (open)', one: 'reminder', none: 'none' };
  return Promise.all([appleSection(by, calendar, todaysEvents()), appleSection(by, reminders, listReminders())]);
}

/**
 * Gather today's context and turn it into a prompt for the assistant, for the conversation `asks` that it starts:
 * undefined, written out, when it is for none.
 */
export async function briefingPrompt(c: Config, asks: BriefedSession | undefined): Promise<string> {
  const [wx, apple] = await Promise.all([
    weatherSection(c.location),
    process.platform === 'darwin' ? agendaFor({ c, asks }) : [],
  ]);
  const sections = [`Now: ${nowString()}`, wx, ...apple, `Todos (quail):\n${todoLines().join('\n')}`].filter(Boolean);
  return `Give me my briefing for today, based only on the data below. Start with a one-line greeting, then a short, scannable overview: what's scheduled, what's due or overdue (compare dates to today), the weather if known and whether I need an umbrella or jacket, and one suggestion for what to tackle first. Keep it under 150 words. Don't invent events. If something was not checked, say so and why.

<today>
${sections.join('\n\n')}
</today>`;
}
