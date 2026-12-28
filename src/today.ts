import { appleProblem, listReminders, REMINDERS_SHOWN, todaysEvents } from './apple';
import { nowString } from './clock';
import type { Config } from './config';
import { todosCounted, todosForChat } from './store/assistant';
import { imperial } from './tools/location/units';
import { firstLines } from './util/count';
import { USER_AGENT } from './util/http';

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

/** What an Apple app has under a title, or why it couldn't be read, so the briefing can say what it doesn't know. */
async function appleSection(app: string, title: string, read: Promise<string[]>, none: string): Promise<string> {
  try {
    const items = await read;
    const lines = items.length ? firstLines(items, REMINDERS_SHOWN, 'item') : [none];
    return `${title}:\n${lines.map((line) => `- ${line}`).join('\n')}`;
  } catch (e) {
    return `${title}: not checked. ${appleProblem(app, e)}`;
  }
}

/** The open to-dos, but only the number of those that can hold the words of a stranger. */
function todoLines(): string[] {
  const todos = todosForChat();
  const named = todos.named.map((t) => `- ${t.text}${t.due ? ` (due ${t.due})` : ''}`);
  const lines = [...named, ...todosCounted(todos).map((line) => `- ${line}`)];
  return lines.length ? lines : ['- none'];
}

/** Gather today's context and turn it into a prompt for the assistant. */
export async function briefingPrompt(c: Config): Promise<string> {
  const mac = process.platform === 'darwin';
  const [wx, events, reminders] = await Promise.all([
    weatherSection(c.location),
    mac ? appleSection('Calendar', 'Calendar today', todaysEvents(), 'nothing scheduled') : '',
    mac ? appleSection('Reminders', 'Apple Reminders (open)', listReminders(), 'none') : '',
  ]);
  const sections = [`Now: ${nowString()}`, wx, events, reminders, `Todos (quail):\n${todoLines().join('\n')}`].filter(
    Boolean,
  );
  return `Give me my briefing for today, based only on the data below. Start with a one-line greeting, then a short, scannable overview: what's scheduled, what's due or overdue (compare dates to today), the weather if known and whether I need an umbrella or jacket, and one suggestion for what to tackle first. Keep it under 150 words. Don't invent events. If something was not checked, say so and why.

<today>
${sections.join('\n\n')}
</today>`;
}
