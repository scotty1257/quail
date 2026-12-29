/**
 * Whether macOS uses an assistive tool on the app, for the pages: a page leaves the rows of a long conversation that
 * are off screen undrawn (web/src/resting.ts), and Chromium keeps the words of a row never drawn out of the
 * accessibility tree, so with such a tool on every row is drawn.
 *
 * What is read is Chromium's accessibility mode (`app.getAccessibilitySupportFeatures()`), any part of it, since
 * `app.accessibilitySupportEnabled` is true only for the complete mode. By Electron's source
 * (45.7, electron_application.mm):
 * - VoiceOver, and any tool that sets AXEnhancedUserInterface or AXManualAccessibility on the app (some window
 *   managers and automation do), turn on the complete mode, the second kind after two seconds.
 * - Any other tool that asks the app for its accessibility role turns on the basic mode, which gives it the page's
 *   tree while `accessibilitySupportEnabled` stays false. Voice Control is the one the source names. Full Keyboard
 *   Access, window managers and automation count too when they ask. This mode stays on until the app quits, so on a Mac
 *   where such a tool runs all day every row is always drawn.
 *
 * Not detected: what asks the app nothing, such as Zoom, Increase Contrast, Reduce Motion and a tool that reads the
 * screen's picture. They need no tree.
 */

/** How often, in ms, the mode is looked at. Reading it takes well under a microsecond. */
export const LOOK_MS = 1000;

/** Whether anything assistive is on, by the features Electron names; anything but an empty list counts as on. */
export const usesAssistive = (features: unknown): boolean => !(Array.isArray(features) && features.length === 0);

/**
 * Follows the mode: `look` reads it and tells the pages when it changed. It is called on a timer as well as on
 * Electron's `accessibility-support-changed`, which can't be relied on alone: VoiceOver being turned on and the basic
 * mode change the mode without the event, and a tool's request sends the event two seconds before the mode follows.
 */
export class AssistiveWatch {
  private last: boolean | undefined;

  constructor(
    private readonly features: () => unknown,
    private readonly tell: (isOn: boolean) => void,
  ) {}

  /** Whether anything assistive is on now. A mode that can't be read counts as on. */
  isOn(): boolean {
    try {
      return usesAssistive(this.features());
    } catch {
      return true;
    }
  }

  look(): void {
    const isOn = this.isOn();
    if (isOn === this.last) return;
    this.last = isOn;
    this.tell(isOn);
  }
}
