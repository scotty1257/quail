import type { Json } from '../autonomy/digest';

/** quail-sense, one JSON object a line, at most 1 MiB. `v` is 1 on both sides, or the engine hangs up. */
export type ToSense = { v: 1; id: number; do: string; with: Json };
export type FromSense =
  | { v: 1; id: number; ok: true; result: Json }
  | { v: 1; id: number; ok: false; error: { code: SenseErrorCode; text: string } }
  | { v: 1; on: 'hello'; data: { job: SenseJob; build: string; own: boolean } }
  | { v: 1; on: 'alive' }
  | { v: 1; on: 'health'; data: { state: PermissionState; said: string } }
  | { v: 1; on: string; seq: number; at: number; data: Json };

export type SenseJob = 'calendar' | 'messages' | 'contacts' | 'apps' | 'screen' | 'demo';
export type SenseErrorCode = 'denied' | 'limited' | 'missing' | 'busy' | 'bad' | 'failed';
export type PermissionName =
  | 'fullDisk'
  | 'calendar'
  | 'reminders'
  | 'contacts'
  | 'screen'
  | 'accessibility'
  | 'inputMonitoring'
  | 'microphone'
  | 'callAudio';
export type PermissionState = 'ok' | 'denied' | 'limited' | 'notAsked' | 'unknown';
