import { useSyncExternalStore } from 'react';
import type { Connection } from '../connection';

/**
 * Whether the engine offers voice (the ready frame's `voice` capability), re-rendering when a new ready frame says
 * otherwise. Every voice control is hidden without it: the server offers it only when it can both write down speech
 * and speak.
 */
export function useVoiceAvailable(connection: Pick<Connection, 'onState' | 'offers'>): boolean {
  return useSyncExternalStore(
    (fn) => connection.onState(fn),
    () => connection.offers('voice'),
    () => false,
  );
}
