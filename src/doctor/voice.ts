import { basename } from 'node:path';
import type { Config } from '../config';
import { resolveVoice } from '../voice/dictate';
import type { Check } from './check';

/**
 * Voice input (ctrl+t): the recorder, whisper.cpp and the model. Informational when it isn't set up: voice input is
 * optional, so a machine without it is not a problem, but the line says what to install when someone wants it. A
 * model file that isn't a whisper model is a warning, because ctrl+t then fails every time.
 */
export function voiceCheck(config: Pick<Config, 'voice'>): Check {
  const r = resolveVoice(config.voice);
  if (!r.ok) {
    // A model file that is there but broken means someone set voice up and it fails on every recording: say so.
    const broken = r.message.includes('is not a whisper model');
    return {
      name: 'Voice input',
      status: broken ? 'warn' : 'ok',
      detail: broken ? r.message : `not set up — ${r.message}`,
    };
  }
  const recorder = r.plan.recorder === 'sox' ? 'sox (rec)' : 'ffmpeg';
  return {
    name: 'Voice input',
    status: 'ok',
    detail: `ctrl+t · ${recorder} · ${basename(r.plan.whisper)} · ${basename(r.plan.model)}`,
  };
}
