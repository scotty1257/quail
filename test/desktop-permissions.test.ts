import { describe, expect, it, vi } from 'vitest';
import { allowPermission, microphoneCheck, microphoneGrant } from '../electron/permissions';

const APP = 'quail://app';
const audio = { mediaTypes: ['audio'], requestingUrl: 'quail://app/c/1', isMainFrame: true };

describe('allowPermission', () => {
  it('lets any page write to the clipboard, for the copy buttons', () => {
    expect(allowPermission('clipboard-sanitized-write', {}, APP)).toBe(true);
  });

  it("allows an audio-only media request from the app's own page", () => {
    expect(allowPermission('media', audio, APP)).toBe(true);
    // Chromium serialises an origin as a URL, often with a trailing slash; a page URL names the same origin.
    expect(allowPermission('media', audio, 'quail://app/')).toBe(true);
    expect(allowPermission('media', audio, 'quail://app/c/1?x=1')).toBe(true);
  });

  it('allows an audio permission check from the app, so navigator.mediaDevices sees the microphone', () => {
    expect(allowPermission('media', { mediaType: 'audio', isMainFrame: true }, APP)).toBe(true);
  });

  it('refuses a request that asks for the camera, alone or with the microphone', () => {
    expect(allowPermission('media', { ...audio, mediaTypes: ['video'] }, APP)).toBe(false);
    expect(allowPermission('media', { ...audio, mediaTypes: ['audio', 'video'] }, APP)).toBe(false);
    expect(allowPermission('media', { mediaType: 'video', isMainFrame: true }, APP)).toBe(false);
  });

  it('refuses media when what is asked for is missing or unreadable', () => {
    for (const details of [
      undefined,
      null,
      'audio',
      {},
      { mediaTypes: [] },
      { mediaTypes: 'audio' },
      { mediaTypes: ['audio', 'speaker'] },
      { mediaTypes: [undefined] },
      { mediaType: 'unknown' },
      { mediaType: ['audio'] },
      // Both fields disagreeing is not a request Electron makes; it is refused rather than guessed at.
      { mediaTypes: ['audio'], mediaType: 'video' },
      { mediaTypes: ['video'], mediaType: 'audio' },
    ])
      expect(allowPermission('media', details, APP), JSON.stringify(details)).toBe(false);
  });

  it('refuses media to any other origin', () => {
    for (const origin of [
      undefined,
      '',
      'null',
      'not a url',
      'https://quail.fly',
      'http://localhost:4318',
      'https://app',
      'file:///Users/me/viewer.html',
      'quail://viewer',
      'quail://app:8080',
      'quail://user@app',
      'quail://app.evil.example',
      'quails://app',
    ])
      expect(allowPermission('media', audio, origin), String(origin)).toBe(false);
  });

  it('refuses media to a frame another origin embeds in the app', () => {
    expect(allowPermission('media', { mediaType: 'audio', embeddingOrigin: 'https://evil.example' }, APP)).toBe(false);
    expect(allowPermission('media', { mediaType: 'audio', embeddingOrigin: 42 }, APP)).toBe(false);
    expect(allowPermission('media', { mediaType: 'audio', embeddingOrigin: 'quail://app/' }, APP)).toBe(true);
  });

  it('refuses a request whose frame last loaded a page from another origin', () => {
    expect(allowPermission('media', { ...audio, requestingUrl: 'https://evil.example/' }, APP)).toBe(false);
    expect(allowPermission('media', { ...audio, requestingUrl: 7 }, APP)).toBe(false);
  });

  it('refuses every other permission, from the app or anywhere else', () => {
    for (const permission of ['geolocation', 'notifications', 'display-capture', 'clipboard-read', 'midi', 'unknown'])
      expect(allowPermission(permission, audio, APP), permission).toBe(false);
  });
});

describe('microphoneGrant', () => {
  it('grants when macOS already allows the microphone, without asking', async () => {
    const ask = vi.fn(async () => false);
    expect(await microphoneGrant('granted', ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks macOS the first time and follows the answer', async () => {
    expect(await microphoneGrant('not-determined', async () => true)).toBe(true);
    expect(await microphoneGrant('not-determined', async () => false)).toBe(false);
  });

  it('refuses when asking fails', async () => {
    expect(
      await microphoneGrant('not-determined', async () => {
        throw new Error('no');
      }),
    ).toBe(false);
  });

  it('refuses without asking when the microphone is denied, restricted or the status is unknown', async () => {
    const ask = vi.fn(async () => true);
    for (const status of ['denied', 'restricted', 'unknown', ''])
      expect(await microphoneGrant(status, ask), status).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe('microphoneCheck', () => {
  it('says yes while macOS allows the microphone or has not asked yet, and no once it is turned off', () => {
    expect(microphoneCheck('granted')).toBe(true);
    expect(microphoneCheck('not-determined')).toBe(true);
    for (const status of ['denied', 'restricted', 'unknown', '']) expect(microphoneCheck(status), status).toBe(false);
  });
});
