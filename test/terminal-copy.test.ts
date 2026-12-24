import { beforeEach, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { copyToClipboard } from '../src/ui/clipboard';
import { runSlash, type SlashHost } from '../src/ui/slash';

/* The terminal copies itself, so /copy says at once whether it worked. The clipboard is a stand-in: never the Mac's. */
vi.mock('../src/ui/clipboard', () => ({ copyToClipboard: vi.fn(() => true) }));
beforeEach(() => void vi.mocked(copyToClipboard).mockReset());

it.each([
  [true, 'Copied answer (11 chars)', 'ok'],
  [false, 'Nothing was copied: the clipboard is unavailable. /export saves the conversation to a file.', 'error'],
])('/copy in the terminal (clipboard took it: %s) says "%s" (%s)', async (took, said, tone) => {
  vi.mocked(copyToClipboard).mockReturnValue(took);
  const conversation = Conversation.load({ messages: [{ role: 'assistant', content: 'The answer.' }] });
  const notice = vi.fn();
  await runSlash('/copy', { s: { conversation }, busy: () => false, notice } as unknown as SlashHost);
  expect(copyToClipboard).toHaveBeenCalledWith('The answer.');
  expect(notice.mock.calls).toEqual([[said, tone]]);
});
