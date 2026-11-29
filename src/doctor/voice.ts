import { basename } from 'node:path';
import type { Config } from '../config';
import { resolveVoice } from '../voice/dictate';
import type { Check } from './check';

/**
 * Voice input (ctrl+t): the recorder, whisper.cpp and the model. Always informational: voice input is optional, so a
 * machine without it is not a problem, but the line says what to install when someone wants it.
 */
export function voiceCheck(config: Pick<Config, 'voice'>): Check {
  const r = resolveVoice(config.voice);
  if (!r.ok) return { name: 'Voice input', status: 'ok', detail: `not set up — ${r.message}` };
  const recorder = r.plan.recorder === 'sox' ? 'sox (rec)' : 'ffmpeg';
  return {
    name: 'Voice input',
    status: 'ok',
    detail: `ctrl+t · ${recorder} · ${basename(r.plan.whisper)} · ${basename(r.plan.model)}`,
  };
}
