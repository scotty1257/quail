import { describeStore } from '../../mockup/store';
import type { CommandContext, CommandHost, ViewerShown } from './host';

/**
 * /mockup says what mockups the conversation has, and in the terminal shows them in its viewer window; /mockup clear
 * removes them all. The Quail app and quail web show them in a pane beside the conversation.
 */
export async function cmdMockup(ctx: CommandContext) {
  const { host, arg } = ctx;
  const mockups = host.session().mockups;
  if (!mockups) return host.notice('This conversation has no mockups.', 'info');
  if (!arg) {
    if (!mockups.store.sets.length) return host.say('No mockups yet.');
    const listed = describeStore(mockups.store);
    return host.say(`${listed}\n\n${await whereShown(host)}`);
  }
  if (arg.toLowerCase() !== 'clear')
    return host.notice('Type /mockup to list the mockups, or /mockup clear to remove them all.', 'error');
  const removed = mockups.clear();
  if (!removed) return host.say('There were no mockups to remove.');
  host.say(`Removed ${removed} ${removed === 1 ? 'set' : 'sets'} of mockups.`);
}

/** What a page answers: its Mockups pane has them, and the button (web/src/views/Conversation.tsx) brings the pane back. */
const ON_THE_PAGE =
  'They are in this conversation’s Mockups pane. If the pane is hidden, press “Show the mockups” in the corner of the conversation.';

/** Shows the front end's own viewer window, if it has one; the line that says where the mockups are to be seen. */
async function whereShown(host: CommandHost): Promise<string> {
  if (!host.showViewer) return ON_THE_PAGE;
  try {
    return shownLine(await host.showViewer());
  } catch (e) {
    return `The mockups window couldn't start: ${(e as Error).message}`;
  }
}

/** One line for what showing the window did. The URL is printed only when the browser could not be opened. */
function shownLine(r: ViewerShown): string {
  if (r.kind === 'connected') return 'The mockups are open in your browser.';
  if (r.kind === 'opened') return 'The mockups opened in your browser.';
  return `Open the mockups at ${r.url}`;
}
