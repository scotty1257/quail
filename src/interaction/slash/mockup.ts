import { describeStore } from '../../mockup/store';
import type { CommandContext } from './host';

/**
 * /mockup says what mockups the conversation has; /mockup clear removes them all. Showing them is a pane's job: the
 * Quail app and quail web have one beside the conversation.
 */
export async function cmdMockup(ctx: CommandContext) {
  const { host, arg } = ctx;
  const mockups = host.session().mockups;
  if (!mockups) return host.notice('This conversation has no mockups.', 'info');
  if (!arg) {
    if (!mockups.store.sets.length) return host.say('No mockups yet.');
    const listed = describeStore(mockups.store);
    return host.say(`${listed}\n\nOpen this conversation in the Quail app or quail web to see them.`);
  }
  if (arg.toLowerCase() !== 'clear')
    return host.notice('Type /mockup to list the mockups, or /mockup clear to remove them all.', 'error');
  const removed = mockups.clear();
  if (!removed) return host.say('There were no mockups to remove.');
  host.say(`Removed ${removed} ${removed === 1 ? 'set' : 'sets'} of mockups.`);
}
