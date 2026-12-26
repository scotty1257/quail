import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { savedConversation } from '../src/interaction/lifecycle';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/** The terminal app, whose model runs in Ollama's cloud, after another window read a secret in its conversation. */

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  store.closeDb();
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  fake.cloud = ['faraway'];
  const dir = tempDir('held-secret');
  for (const name of ['QUAIL_CONFIG_DIR', 'QUAIL_DATA_DIR']) vi.stubEnv(name, dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

/** The other window goes on with the conversation, and a secret is read there; this one's model is in the cloud. */
async function secretReadElsewhere(a: Awaited<ReturnType<typeof fullscreenApp>>): Promise<void> {
  await a.press('hello\r');
  await until(() => store.loadSessionById(a.session.id) !== undefined && a.has('Message quail'), 'the first turn');
  const row = store.loadSessionById(a.session.id);
  const { config } = a.session;
  const there = createSession({ config, mode: 'chat', cwd: a.cwd, skills: false, ...savedConversation(row) });
  there.egress.note('read .env');
  for await (const _ of there.run('from there', {
    signal: new AbortController().signal,
    approve: async () => 'yes',
  })) {
    // Only what it saves matters here.
  }
  a.session.model = 'faraway';
}

it('gives a held message back with the follow-up typed behind it, in order and with one notice', async () => {
  const a = await fullscreenApp(fake, { columns: 160, rows: 40 });
  const listing = held();
  try {
    await secretReadElsewhere(a);
    const { length } = fake.requests;

    fake.listing = listing.until; // where the model runs is asked first: time to type another
    await a.press('zebra\r');
    await until(() => a.has('went on in another window'), 'the turns of the other window');
    await a.press('yak\r');
    listing.release();
    await until(() => a.has('Nothing was sent'), 'the notice');
    await until(() => a.has('› zebra') && a.screen().some((l) => /^\W*yak$/.test(l)), 'both in the prompt');

    const rows = a.screen();
    expect(rows.filter((l) => l.includes('Nothing was sent'))).toHaveLength(1);
    expect(rows.findLastIndex((l) => l.includes('zebra'))).toBeLessThan(rows.findLastIndex((l) => l.includes('yak')));
    expect(fake.requests).toHaveLength(length);
  } finally {
    listing.release();
    a.stop();
  }
});

it('gives a held message back to the prompt, not to the box an action asks for words in', async () => {
  const a = await fullscreenApp(fake, { columns: 160, rows: 40 });
  const listing = held();
  try {
    await secretReadElsewhere(a);
    fake.listing = listing.until;
    await a.press('zebra\r');
    await until(() => a.has('went on in another window'), 'the turns of the other window');
    await a.press('yak');
    await a.press('\x10'); // ctrl+p
    await until(() => a.has('Find an action'), 'the action search');
    await a.press('rename');
    await wait(APPROVAL_GRACE_MS + 20);
    await a.press('\r');
    await until(() => a.has('Rename the conversation · enter runs it'), 'the box for the title');
    await a.press('Birds');
    listing.release();
    await until(() => a.has('Nothing was sent'), 'the notice');
    expect(a.has('› Birds')).toBe(true);
    await a.press('\r');
    await until(() => a.has('Renamed to “Birds”'), 'the title');
    await until(() => a.has('› zebra') && a.screen().some((l) => /^\W*yak$/.test(l)), 'both in the prompt');
  } finally {
    listing.release();
    a.stop();
  }
});

it('sends what is typed behind a ! command once the owner has chosen the model', async () => {
  const a = await fullscreenApp(fake, { columns: 160, rows: 40 });
  const gate = join(a.cwd, 'gate');
  try {
    await secretReadElsewhere(a);
    await a.press('zebra\r');
    await until(() => a.has('Nothing was sent') && a.has('› zebra'), 'the message back in the prompt');
    await a.press('\x15'); // ctrl+u empties the prompt
    await until(() => a.has('Message quail'), 'an empty prompt');
    await a.press('/model faraway\r');
    await until(() => a.has('Model → faraway'), 'the choice');

    await a.press(`!while [ ! -f '${gate}' ]; do sleep 0.05; done\r`);
    await until(() => a.has('Running') || a.has('! while'), 'the command');
    await a.press('yak\r');
    writeFileSync(gate, '');
    await until(() => JSON.stringify(fake.requests.at(-1)?.messages).includes('yak'), 'the message at the model');
    expect(fake.requests.at(-1)?.model).toBe('faraway');
  } finally {
    writeFileSync(gate, '');
    a.stop();
  }
});
