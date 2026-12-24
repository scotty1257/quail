import { useCallback, useRef, useState } from 'react';
import type { SessionRow } from '../../../src/engine/protocol/results';
import { confirmText, type DeleteQuestion } from '../sessions';
import { commandsRunningIn } from '../terminal/live';
import { draftsIn } from '../unsent';

/**
 * The question before a delete, for a list's dialog: `ask` opens it on some rows, once the app has said what runs in
 * their terminals; `asking` is those rows while it is up; `question` is its words, which stay while the dialog closes.
 */
export function useDeleteQuestion<Row extends Pick<SessionRow, 'id' | 'title' | 'waiting'>>(): {
  asking: Row[] | undefined;
  question: DeleteQuestion | undefined;
  ask: (rows: Row[]) => Promise<void>;
  close: () => void;
} {
  const [asking, setAsking] = useState<Row[]>();
  const question = useRef<DeleteQuestion>(undefined);
  const ask = useCallback(async (rows: Row[]) => {
    const running = await commandsRunningIn(rows.map((row) => row.id));
    question.current = confirmText(rows, running, draftsIn(rows.map((row) => row.id)));
    setAsking(rows);
  }, []);
  const close = useCallback(() => setAsking(undefined), []);
  return { asking, question: question.current, ask, close };
}
