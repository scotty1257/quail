import { describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { type CommandHost, runCommand } from '../src/interaction/slash';

async function typed(line: string, session: Record<string, unknown>) {
  const notices: string[] = [];
  const host = {
    session: () => session,
    busy: () => false,
    notice: (m: string) => void notices.push(m),
    refresh: () => {},
  } as unknown as CommandHost;
  await runCommand(host, line);
  return notices;
}

// /say reports a missing speech engine and stops on anything but macOS, so its cases run only on the Mac.
const onMac = process.platform === 'darwin';

describe('on/off arguments of /say and /web', () => {
  const config = (speak: boolean) => {
    const c = structuredClone(DEFAULTS);
    c.voice.engine = 'say';
    c.voice.speak = speak;
    return c;
  };

  it.skipIf(!onMac)('/say off leaves reading aloud off, and /say on leaves it on', async () => {
    const off = config(false);
    await typed('/say off', { config: off });
    expect(off.voice.speak).toBe(false);
    const on = config(true);
    await typed('/say on', { config: on });
    expect(on.voice.speak).toBe(true);
  });

  it.skipIf(!onMac)('/say on and /say off set the state, bare /say toggles, other words change nothing', async () => {
    const c = config(false);
    await typed('/say on', { config: c });
    expect(c.voice.speak).toBe(true);
    await typed('/say off', { config: c });
    expect(c.voice.speak).toBe(false);
    await typed('/say', { config: c });
    expect(c.voice.speak).toBe(true);
    const notices = await typed('/say loud', { config: c });
    expect(c.voice.speak).toBe(true);
    expect(notices.join()).toContain('Usage: /say');
  });

  it('/web on does not turn grounding off, and unknown words print usage', async () => {
    const s: Record<string, unknown> = { config: config(false), grounding: 'always' };
    const notices = await typed('/web on', s);
    expect(s.grounding).toBe('always');
    expect(notices.join()).toContain('Usage: /web');
  });

  it('/web sets a named mode and bare /web cycles', async () => {
    const chooseWeb = (choice: string) => {
      s.grounding = choice;
    };
    const s: Record<string, unknown> = { config: config(false), grounding: 'off', chooseWeb };
    await typed('/web always', s);
    expect(s.grounding).toBe('always');
    await typed('/web', s);
    expect(s.grounding).toBe('off');
    await typed('/web auto', s);
    expect(s.grounding).toBe('auto');
  });

  it.each(['code', 'work'])('/web in %s mode says it has no effect there, and changes nothing', async (mode) => {
    for (const line of ['/web always', '/web off', '/web']) {
      const s: Record<string, unknown> = { config: config(false), mode, grounding: 'off' };
      const said = (await typed(line, s)).join();
      expect(said, line).not.toContain('searches before every answer');
      expect(said, line).toContain('only for ask and chat');
      expect(s.grounding).toBe('off');
    }
  });
});
