import type { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { IPC } from '../electron/ipc';
import type { DesktopBridge } from '../web/src/desktop';

/* The preload's side of Electron: what it puts on the page, and its channels to the main process. */
const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');
  const main = new EventEmitter();
  const asked: string[] = [];
  const sent: unknown[][] = [];
  const page: Record<string, unknown> = {};
  return { main, asked, sent, page };
});
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, value: unknown) => void (fake.page[name] = value) },
  ipcRenderer: Object.assign(fake.main as EventEmitter, {
    send: (channel: string, ...args: unknown[]) => {
      fake.asked.push(channel);
      fake.sent.push([channel, ...args]);
      // The main process may answer at once.
      if (channel === IPC.assistive) fake.main.emit(channel, {}, false);
    },
  }),
  webUtils: {},
}));

it('asks whether a screen reader is on, listening first, and hands on each answer as it came until told to stop', async () => {
  await import('../electron/preload');
  const bridge = fake.page.quailDesktop as DesktopBridge;
  expect(fake.asked).toEqual([]);
  const heard: unknown[] = [];
  const stop = bridge.onAssistive?.((isOn) => heard.push(isOn));
  expect(fake.asked).toEqual([IPC.assistive]);
  expect(heard).toEqual([false]);
  fake.main.emit(IPC.assistive, {}, true);
  fake.main.emit(IPC.assistive, {}, undefined);
  expect(heard).toEqual([false, true, undefined]);
  stop?.();
  fake.main.emit(IPC.assistive, {}, false);
  expect(heard).toHaveLength(3);
});

it("reports the page's theme choice with the light and the dark theme", async () => {
  await import('../electron/preload');
  const pair = { light: 'one-light', dark: 'nord' } as const;
  (fake.page.quailDesktop as DesktopBridge).theme?.('system', pair);
  expect(fake.sent.at(-1)).toEqual([IPC.theme, 'system', pair]);
});
