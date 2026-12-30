import { basename } from 'node:path';
import { CONFIG_FILE, RESTART, SERVER_CONFIG_FILE, TERMINAL_PANE } from '../advice';
import type { Config } from '../config';
import { surface } from '../util/surface';
import { resolveTranscription, resolveVoice } from '../voice/dictate';
import { DEFAULT_SPEED, resolveSpeech, voiceName } from '../voice/tts';
import type { Check } from './check';

/**
 * Where the commands and settings in src/voice's messages are for a page, and what makes them count: the engine looks
 * its voice up once (SessionHub.voice).
 */
const WHERE = {
  app: `Run commands in ${TERMINAL_PANE}; [voice] settings are in Settings ▸ Voice or ${CONFIG_FILE}. Then ${RESTART.app}.`,
  web: `Run commands on the server; [voice] settings are in Settings ▸ Voice or ${SERVER_CONFIG_FILE}. Then ${RESTART.web}.`,
};

/** The speech engine a page needs, by its name and as Settings ▸ Voice lists it. */
export const PAGE_ENGINE = { name: 'Qwen3-TTS', choice: 'qwen' };

/** Why macOS say is no voice for a page: without that engine it is offered none (src/engine/voice.ts). */
const PAGE_NEEDS_ENGINE = `the mic button, Talk and Read answers aloud need the ${PAGE_ENGINE.name} voice`;

/**
 * Voice input (ctrl+t): the recorder, whisper.cpp and the model. Informational when it isn't set up: voice input is
 * optional, so a machine without it is not a problem, but the line says what to install when someone wants it. A
 * model file that isn't a whisper model is a warning, because ctrl+t then fails every time.
 */
export function voiceCheck(config: Pick<Config, 'voice'>, at = surface()): Check {
  if (at !== 'terminal') return pageVoiceCheck(config.voice, at);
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

/** Voice input on a page, the app's or a browser's, which records itself: whisper.cpp and the model, no recorder. */
function pageVoiceCheck(voice: Config['voice'], at: 'app' | 'web'): Check {
  const name = 'Voice input';
  if (!voice.input)
    return { name, status: 'ok', detail: `off — turn on Voice input in Settings ▸ Voice, then ${RESTART[at]}` };
  const r = resolveTranscription(voice);
  if (r.ok) return { name, status: 'ok', detail: `${basename(r.plan.whisper)} · ${basename(r.plan.model)}` };
  if (r.message.includes('is not a whisper model'))
    return {
      name,
      status: 'warn',
      detail: r.message,
      fix: 'Delete it, then choose Check again to see how to download one',
    };
  return { name, status: 'ok', detail: `not set up — ${r.message} ${WHERE[at]}` };
}

/**
 * Voice output (/say): the Qwen3-TTS voice. Informational when the model isn't set up, since `say` reads answers
 * instead in a terminal on a Mac, and the line gives the setup. A voice clip, speed or ttsModel folder that can't be
 * used is a warning: someone set it up and it never works.
 */
export function voiceOutputCheck(config: Pick<Config, 'voice'>, at = surface()): Check {
  const v = config.voice;
  if (v.engine === 'say')
    return {
      name: 'Voice output',
      status: 'ok',
      detail:
        at === 'terminal'
          ? 'macOS say ([voice] engine = "say")'
          : `off ${at === 'app' ? 'in the app' : 'on quail web'} — ${PAGE_NEEDS_ENGINE}, and Speech engine is say, which speaks only in a terminal. Choose ${PAGE_ENGINE.choice} in Settings ▸ Voice, then ${RESTART[at]}.`,
    };
  const r = resolveSpeech(v);
  if (r.ok) {
    const speed = r.plan.speed === DEFAULT_SPEED ? '' : ` · speed ${r.plan.speed}`;
    return { name: 'Voice output', status: 'ok', detail: `qwen · ${voiceName(r.plan)}${speed}` };
  }
  const configured = Boolean(v.ttsModel) || /^\[voice\] (name|speed)/.test(r.message);
  if (at !== 'terminal')
    return {
      name: 'Voice output',
      status: configured ? 'warn' : 'ok',
      detail: `${configured ? 'off' : 'not set up'} — ${PAGE_NEEDS_ENGINE}. ${r.message.replace(/\.$/, '')}. ${WHERE[at]}`,
    };
  const fallback = process.platform === 'darwin' ? ', answers are read with macOS say' : '';
  return {
    name: 'Voice output',
    status: configured ? 'warn' : 'ok',
    detail: configured ? r.message : `not set up${fallback} — ${r.message}`,
  };
}
