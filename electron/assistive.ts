/**
 * Whether a screen reader, or a tool that reads as one does, uses the app. A page leaves the rows of a long
 * conversation that are far off screen undrawn (web/src/resting.ts), and Chromium keeps the words of a row never drawn
 * out of the accessibility tree, so with such a tool on every row is drawn.
 *
 * It is told from the parts of Chromium's accessibility mode (`app.getAccessibilitySupportFeatures()`), by the source
 * of Electron 45.7 (electron_application.mm, electron_api_app.cc) and Chromium's ax_mode.h:
 * - The complete mode is nativeAPIs, webContents, inlineTextBoxes and extendedProperties. VoiceOver turns it on, with
 *   screenReader, and so does a tool that sets AXEnhancedUserInterface or AXManualAccessibility on the app, two
 *   seconds later. Every row is drawn.
 * - The basic mode is nativeAPIs and webContents. It comes on as soon as anything asks the app for its accessibility
 *   role, and stays until the app quits. That is no sign of a screen reader: on the author's Mac it follows a
 *   window's first focus within a fifth of a second, in a bare Electron window too. Rows are left undrawn.
 *
 * So a tool that reads the page in the basic mode (Voice Control is the one Electron's source names; window managers
 * and automation can be others) finds the words of every row in view and near it, and an empty list item for a row
 * far off screen that was never scrolled to. Such tools act on what is on screen.
 */

/** How often, in ms, the mode is looked at. Reading it takes well under a microsecond. */
export const LOOK_MS = 1000;

/** The parts of the basic mode. */
const BASIC: readonly unknown[] = ['nativeAPIs', 'webContents'];

/** Whether every row is to be drawn: for any part beyond the basic mode's, a name not known here, or no list at all. */
export const readsWholePage = (features: unknown): boolean =>
  !Array.isArray(features) || features.some((feature) => !BASIC.includes(feature));

/**
 * Follows the mode: `look` reads it and tells every page when the answer changed. It is called on a timer as well as on
 * Electron's `accessibility-support-changed`, which can't be relied on alone: VoiceOver being turned on changes the
 * mode without the event, and a tool's request sends the event two seconds before the mode follows.
 */
export class AssistiveWatch {
  private last: boolean | undefined;

  constructor(
    private readonly features: () => unknown,
    private readonly tell: (isOn: boolean) => void,
  ) {}

  look(): void {
    this.answer();
  }

  /**
   * The answer for a page that asks. It counts as a look: a page told something the watch had not noted would never
   * hear of a change back before the next one.
   */
  answer(): boolean {
    const isOn = this.isOn();
    if (isOn !== this.last) {
      this.last = isOn;
      this.tell(isOn);
    }
    return isOn;
  }

  /** A mode that can't be read counts as on. */
  private isOn(): boolean {
    try {
      return readsWholePage(this.features());
    } catch {
      return true;
    }
  }
}
