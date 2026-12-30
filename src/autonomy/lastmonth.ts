import { homedir } from 'node:os';
import { type GrantRecord, grantRecords } from '../store/assistant';
import { getDb } from '../store/db';
import { endOf } from './allowable';
import { specOf } from './kinds';
import { doesSaid } from './words';

/**
 * What each standing yes did in the last 30 days, and how the owner answered the cards that came without one. It is there
 * to judge the numbers of RECORD (record.ts) by, which are guesses.
 */

const MONTH_MS = 30 * 24 * 3_600_000;

export interface GrantMonth {
  id: number;
  /** "Send mail to ana@example.com". */
  title: string;
  /** It goes out and can't be called back, so it is said to be sent and not done. */
  isSent: boolean;
  done: number;
  stopped: number;
  back: number;
  wrong: number;
  unsure: number;
  failed: number;
  expires: number;
  ended?: { at: number; why: string };
}

export interface AskedMonth {
  yes: number;
  changed: number;
  no: number;
  lapsed: number;
}

const BY_GRANT = `SELECT state, count(*) AS n, count(wrong) AS wrong FROM effects
WHERE grant_id = :id AND changed > :since GROUP BY state`;

function grantMonth(grant: GrantRecord, now: number): GrantMonth {
  const rows = getDb()
    .prepare(BY_GRANT)
    .all({ id: grant.id, since: now - MONTH_MS });
  const count = (state: string) => Number(rows.find((row) => row.state === state)?.n ?? 0);
  const { id, kind, expires } = grant;
  return {
    ...{ id, title: doesSaid(grant, homedir()), isSent: specOf(kind)?.tier === 'hold', expires },
    done: count('done') + count('undone'),
    ...{ stopped: count('stopped'), back: count('undone'), unsure: count('unknown'), failed: count('failed') },
    wrong: rows.reduce((sum, row) => sum + Number(row.wrong), 0),
    ended: endOf(grant, now),
  };
}

/**
 * How the owner answered what quail asked by itself. A chat asks somebody who is there, which says nothing of what could go
 * without them. The owner's own version of a card is that same card, answered with a change.
 */
const ASKED = `SELECT count(*) AS n, CASE
    WHEN state = 'edited' THEN 'changed'
    WHEN state = 'declined' THEN 'no'
    WHEN decided_by = 'owner' THEN 'yes'
    WHEN decided_by IS NULL AND state = 'expired' THEN 'lapsed'
  END AS answer
FROM effects e
WHERE made > :since AND origin NOT IN ('chat', 'live')
  AND NOT EXISTS (SELECT 1 FROM effects before WHERE before.id = e.after AND before.state = 'edited')
GROUP BY answer`;

function askedMonth(now: number): AskedMonth {
  const rows = getDb()
    .prepare(ASKED)
    .all({ since: now - MONTH_MS });
  const count = (answer: string) => Number(rows.find((row) => row.answer === answer)?.n ?? 0);
  return { yes: count('yes'), changed: count('changed'), no: count('no'), lapsed: count('lapsed') };
}

export const lastMonth = (now: number): { grants: GrantMonth[]; asked: AskedMonth } => ({
  grants: grantRecords(now - MONTH_MS).map((grant) => grantMonth(grant, now)),
  asked: askedMonth(now),
});
