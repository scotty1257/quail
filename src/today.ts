import { listReminders, todaysEvents } from './apple';
import type { Config } from './config';
import { listTodos } from './store/db';
import { nowString } from './tools/personal';
import { USER_AGENT } from './util/http';

async function weather(location: string): Promise<string | undefined> {
  if (!location) return;
  try {
    const r = await fetch(`https://wttr.in/${encodeURIComponent(location)}?format=j1`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return;
    const j = (await r.json()) as {
      current_condition: { temp_C: string; FeelsLikeC: string; weatherDesc: { value: string }[] }[];
      weather: { maxtempC: string; mintempC: string; hourly: { chanceofrain: string }[] }[];
    };
    const now = j.current_condition[0];
    const day = j.weather[0];
    const rain = Math.max(...day.hourly.map((h) => Number(h.chanceofrain) || 0));
    return `${now.weatherDesc[0]?.value ?? ''}, ${now.temp_C}°C (feels ${now.FeelsLikeC}°C); today ${day.mintempC}–${day.maxtempC}°C, up to ${rain}% chance of rain`;
  } catch {
    return;
  }
}

const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => v,
    () => undefined,
  );

/** Gather today's context and turn it into a prompt for the assistant. */
export async function briefingPrompt(c: Config): Promise<string> {
  const mac = process.platform === 'darwin';
  const [events, reminders, wx] = await Promise.all([
    mac ? settle(todaysEvents()) : undefined,
    mac ? settle(listReminders()) : undefined,
    weather(c.location),
  ]);
  const todos = listTodos();
  const sections = [
    `Now: ${nowString()}`,
    wx ? `Weather in ${c.location}: ${wx}` : c.location ? '' : '(No location configured for weather.)',
    events ? `Calendar today:\n${events.map((e) => `- ${e}`).join('\n') || '- nothing scheduled'}` : '',
    reminders?.length ? `Apple Reminders (open):\n${reminders.map((r) => `- ${r}`).join('\n')}` : '',
    `Todos (quail):\n${todos.map((t) => `- ${t.text}${t.due ? ` (due ${t.due})` : ''}`).join('\n') || '- none'}`,
  ].filter(Boolean);
  return `Give me my briefing for today, based only on the data below. Start with a one-line greeting, then a short, scannable overview: what's scheduled, what's due or overdue (compare dates to today), the weather if known and whether I need an umbrella or jacket, and one suggestion for what to tackle first. Keep it under 150 words. Don't invent events.

<today>
${sections.join('\n\n')}
</today>`;
}
