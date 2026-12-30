import { useSyncExternalStore } from 'react';
import type { Connection } from './connection';

/**
 * Whether pictures are drawn on this Mac (the ready frame's `pictures` capability, which only the app's own windows
 * get); undefined until the engine has first said what it offers, so that a page opened by its address waits for it.
 */
export function usePicturesOffered(
  connection: Pick<Connection, 'onState' | 'offers' | 'engineVersion'>,
): boolean | undefined {
  return useSyncExternalStore(
    (fn) => connection.onState(fn),
    () => (connection.engineVersion === undefined ? undefined : connection.offers('pictures')),
    () => undefined,
  );
}
