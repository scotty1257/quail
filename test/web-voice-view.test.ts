import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Composer, DICTATION_ANNOUNCEMENT } from '../web/src/views/Composer';
import { SettingsPage } from '../web/src/views/Settings';
import { clock, litBars, MicButton, ReadingAloud, TalkButton, TalkStatus } from '../web/src/views/Voice';

const never = (() => new Promise(() => {})) as never;
const composer = (props: Partial<Parameters<typeof Composer>[0]> = {}) =>
  renderToStaticMarkup(createElement(Composer, { connection: { request: never }, onError: () => {}, ...props }));

describe('the voice controls in the composer', () => {
  it('show a mic button and the Talk switch only when the engine offers voice', () => {
    const talk = createElement(TalkButton, { on: false, onToggle: () => {} });
    const without = composer({ talk });
    expect(without).not.toContain('Record a message');
    expect(without).not.toContain('Talk: speak');
    const withVoice = composer({ voice: true, talk });
    expect(withVoice).toContain('aria-label="Record a message"');
    expect(withVoice).toContain('iconoir-microphone');
    expect(withVoice).toContain('aria-label="Talk: speak and hear the answers"');
    // The mic and Talk sit in the row under the box, just before Send, and the mic's news goes to a polite live
    // region.
    const footer = createElement('span', { className: 'test-footer' }, 'footer');
    const laidOut = composer({ voice: true, talk, footer });
    const under = laidOut.slice(laidOut.indexOf('class="test-footer"'));
    expect(under.indexOf('Record a message')).toBeGreaterThan(-1);
    expect(under.indexOf('Record a message')).toBeLessThan(under.indexOf('Talk: speak'));
    expect(under.indexOf('Talk: speak')).toBeLessThan(under.indexOf('astryx-chat-send-button'));
    expect(withVoice).toMatch(/role="status" aria-live="polite"/);
  });

  it('records with a live level and a timer, and is busy while the words are written down', () => {
    const recording = renderToStaticMarkup(
      createElement(MicButton, { phase: 'recording', level: 0.8, seconds: 7.4, onToggle: () => {} }),
    );
    expect(recording).toContain('aria-label="Stop recording and write it down (Enter). Escape cancels."');
    expect(recording).toContain('0:07');
    expect(recording.match(/voice-level-lit/g)).toHaveLength(4);
    const busy = renderToStaticMarkup(
      createElement(MicButton, { phase: 'transcribing', level: 0, seconds: 3, onToggle: () => {} }),
    );
    expect(busy).toContain('aria-label="Writing down what you said"');
    expect(busy).toContain('aria-busy="true"');
    expect(DICTATION_ANNOUNCEMENT.recording).toMatch(/Enter to stop, Escape to cancel/);
  });

  it('marks the Talk switch pressed when on', () => {
    const on = renderToStaticMarkup(createElement(TalkButton, { on: true, onToggle: () => {} }));
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain('aria-label="Turn Talk off"');
    expect(on).toContain('talk-on');
  });

  it('times a recording in minutes and seconds, and lights the meter from any sound', () => {
    expect([clock(0), clock(7.9), clock(61), clock(-1)]).toEqual(['0:00', '0:07', '1:01', '0:00']);
    expect([litBars(0), litBars(0.06), litBars(0.5), litBars(1)]).toEqual([0, 1, 3, 5]);
  });
});

describe('the Talk strip', () => {
  const strip = (phase: Parameters<typeof TalkStatus>[0]['phase'], canQuiet = false) =>
    renderToStaticMarkup(createElement(TalkStatus, { phase, level: 0.5, canQuiet, onInterrupt: () => {} }));

  it('is absent while Talk is off', () => {
    expect(strip('off')).toBe('');
  });

  it('says listening with the level, and pecks while quail thinks', () => {
    expect(strip('listening')).toContain('Listening');
    expect(strip('listening')).toContain('voice-level');
    expect(strip('thinking')).toContain('bird-pecking');
    expect(strip('paused')).toContain('Paused until you answer');
  });

  it('is a button that quiets quail while it says what it is doing, as a phone has no Escape', () => {
    expect(strip('thinking')).toMatch(/^<div/);
    const button = strip('thinking', true);
    expect(button).toMatch(/^<button type="button"/);
    expect(button).toContain('Thinking. Tap or press Escape to quiet Quail');
    expect(button).toContain('bird-pecking');
  });

  it('is a button that stops the speech while quail speaks', () => {
    expect(strip('speaking')).toMatch(/^<button type="button" class="talk-status talk-speaking">/);
    expect(strip('speaking')).toContain('press Escape to stop');
    expect(renderToStaticMarkup(createElement(ReadingAloud, { onStop: () => {} }))).toMatch(/^<button/);
  });
});

describe('the Read answers aloud setting', () => {
  it('shows in a Voice section only when the engine offers voice', () => {
    const page = (voice: boolean) => renderToStaticMarkup(createElement(SettingsPage, { request: never, voice }));
    expect(page(false)).not.toContain('Read answers aloud');
    expect(page(false)).not.toContain('Say what quail is doing');
    const shown = page(true);
    expect(shown).toContain('id="settings-voice"');
    expect(shown).toContain('Read answers aloud');
    expect(shown).toContain('Kept in this browser');
    expect(shown).toContain('Say what quail is doing in Talk');
  });
});
