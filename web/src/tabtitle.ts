/**
 * What the browser's tab is called: the page or the open conversation, then the app, with the number of conversations
 * waiting in front ("(2) Fix the login · Quail"). The app's windows have the same title, which macOS lists in the
 * Window menu. A document window is named for its file instead (documentTitle in document.ts).
 */
import { attentionTitle } from '../../src/interaction/attention';
import type { Route } from './router';

const APP_NAME = 'Quail';

/** The pages with a name of their own, called what the sidebar or their heading calls them. */
const PAGE_NAMES: Partial<Record<Route['page'], string>> = {
  sessions: 'Conversations',
  projects: 'Projects',
  money: 'Money',
  assistant: 'Assistant',
  pictures: 'Pictures',
  extensions: 'Extensions',
  memory: 'Memory',
  settings: 'Settings',
  health: 'Health',
  enroll: 'Add this device',
  approve: 'Link a device',
  'app-signin': 'Sign in the Quail app',
  notFound: 'Not found',
};

/**
 * The name of what the page shows, or undefined on home, which is the app itself. Signed out, every page but the
 * enrolment link shows the sign-in card, so the title says that and not which conversation was open.
 */
export function pageName(route: Route, about: { conversation?: string; signedOut?: boolean }): string | undefined {
  if (about.signedOut && route.page !== 'enroll') return 'Sign in';
  return route.page === 'conversation' ? about.conversation : PAGE_NAMES[route.page];
}

/**
 * The tab's title, put together from the two things it says. They change at different times (a page opens, an approval
 * arrives), and each must keep the other, so this is the one place that writes the title.
 */
export class TabTitle {
  private name: string | undefined;
  private waiting = 0;

  constructor(private readonly write: (title: string) => void) {}

  /** The page now shows `name`; undefined is home. */
  shows(name: string | undefined): void {
    this.name = name;
    this.update();
  }

  /** `count` conversations wait for the owner, as the sidebar marks them. */
  waits(count: number): void {
    this.waiting = count;
    this.update();
  }

  private update(): void {
    this.write(attentionTitle(this.name ? `${this.name} · ${APP_NAME}` : APP_NAME, this.waiting));
  }
}
