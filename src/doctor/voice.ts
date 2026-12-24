import { basename } from 'node:path';
import type { Config } from '../config';
import { inDesktopApp } from '../util/inapp';
import { resolveTranscription, resolveVoice } from '../voice/dictate';
import { resolveSpeech } from '../voice/tts';
import type { Check } from './check';
import { CONFIG_FILE, TERMINAL_PANE } from './inapp';

/** Where the commands and settings in src/voice's messages are, in the app. */
const WHERE_IN_APP = `Run commands in ${TERMINAL_PANE}; [voice] settings are in Settings ▸ Voice or ${CONFIG_FILE}.`;

/**
 * Voice input (ctrl+t): the recorder, whisper.cpp and the model. Informational when it isn't set up: voice input is
 * optional, so a machine without it is not a problem, but the line says what to install when someone wants it. A
 * model file that isn't a whisper model is a warning, because ctrl+t then fails every time.
 */
export function voiceCheck(config: Pick<Config, 'voice'>, inApp = inDesktopApp()): Check {
  if (inApp) return appVoiceCheck(config.voice);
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

/** Voice input in the desktop app, whose window records: whisper.cpp and the model, and no recorder. */
function appVoiceCheck(voice: Config['voice']): Check {
  const name = 'Voice input';
  if (!voice.input) return { name, status: 'ok', detail: 'off — turn on Voice input in Settings ▸ Voice' };
  const r = resolveTranscription(voice);
  if (r.ok) return { name, status: 'ok', detail: `${basename(r.plan.whisper)} · ${basename(r.plan.model)}` };
  if (r.message.includes('is not a whisper model'))
    return {
      name,
      status: 'warn',
      detail: r.message,
      fix: 'Delete it, then choose Check again to see how to download one',
    };
  return { name, status: 'ok', detail: `not set up — ${r.message} ${WHERE_IN_APP}` };
}

/**
 * Voice output (/say): the Kokoro model and voice. Informational when the model isn't downloaded, since `say` reads
 * answers instead on a Mac, and the line gives the download. A wrong voice name or a ttsModel folder that isn't a
 * Kokoro model is a warning: someone set it up and it never works.
 */
export function voiceOutputCheck(config: Pick<Config, 'voice'>, inApp = inDesktopApp()): Check {
  const v = config.voice;
  if (v.engine === 'say') return { name: 'Voice output', status: 'ok', detail: 'macOS say ([voice] engine = "say")' };
  const r = resolveSpeech(v);
  if (r.ok) {
    const speed = r.plan.speed === 1 ? '' : ` · speed ${r.plan.speed}`;
    return { name: 'Voice output', status: 'ok', detail: `kokoro · ${r.plan.voice}${speed}` };
  }
  // The app's Talk has no fallback: without Kokoro it isn't offered.
  const fallback = process.platform === 'darwin' && !inApp ? ', answers are read with macOS say' : '';
  const message = inApp ? `${r.message.replace(/\.$/, '')}. ${WHERE_IN_APP}` : r.message;
  const configured = Boolean(v.ttsModel) || r.message.startsWith('[voice] name');
  return {
    name: 'Voice output',
    status: configured ? 'warn' : 'ok',
    detail: configured ? message : `not set up${fallback} — ${message}`,
  };
}
