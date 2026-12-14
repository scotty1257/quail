import { basename } from 'node:path';
import type { Config } from '../config';
import { resolveVoice } from '../voice/dictate';
import { resolveSpeech } from '../voice/tts';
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

/**
 * Voice output (/say): the Kokoro model and voice. Informational when the model isn't downloaded, since `say` reads
 * answers instead on a Mac, and the line gives the download. A wrong voice name or a ttsModel folder that isn't a
 * Kokoro model is a warning: someone set it up and it never works.
 */
export function voiceOutputCheck(config: Pick<Config, 'voice'>): Check {
  const v = config.voice;
  if (v.engine === 'say') return { name: 'Voice output', status: 'ok', detail: 'macOS say ([voice] engine = "say")' };
  const r = resolveSpeech(v);
  if (r.ok) {
    const speed = r.plan.speed === 1 ? '' : ` · speed ${r.plan.speed}`;
    return { name: 'Voice output', status: 'ok', detail: `kokoro · ${r.plan.voice}${speed}` };
  }
  const fallback = process.platform === 'darwin' ? ', answers are read with macOS say' : '';
  const configured = Boolean(v.ttsModel) || r.message.startsWith('[voice] name');
  return {
    name: 'Voice output',
    status: configured ? 'warn' : 'ok',
    detail: configured ? r.message : `not set up${fallback} — ${r.message}`,
  };
}
