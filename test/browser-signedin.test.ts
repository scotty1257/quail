import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { usesProxy } from '../src/browser/proxy';
import { recordFile, SignedIn, sameAsKept } from '../src/browser/signedin';
import { tempDir } from './helpers';

/** The sites where the owner may be signed in, by what they did in quail's window. */

let profile: string;
let cookies: string[] | undefined;
beforeEach(() => {
  profile = join(tempDir('signed-in'), 'browser');
  mkdirSync(profile);
  cookies = [];
});

const record = () =>
  new SignedIn(profile, async () => {
    if (!cookies) throw new Error('no answer');
    return cookies.map((domain) => ({ domain }));
  });
const counts = async (r: SignedIn, address: string) => (await r.among([address])).length > 0;

describe('a site counts as signed in', () => {
  it('once it was used by hand, by the name a yes is kept under', async () => {
    const r = record();
    expect(await r.among(['https://mail.example.com/in'])).toEqual([]);
    r.usedByHand('https://mail.example.com');
    expect(await r.among(['https://mail.example.com/in', 'https://other.org/', 'about:blank'])).toEqual([
      'mail.example.com',
    ]);
  });

  it('with the hosts its cookies go to, and with no other of its domain', async () => {
    const r = record();
    r.usedByHand('https://www.shop.co.uk');
    expect(await counts(r, 'https://shop.co.uk/')).toBe(true); // a yes for one is a yes for the other
    expect(await counts(r, 'https://api.shop.co.uk/')).toBe(false);
    cookies = ['.shop.co.uk'];
    expect(await counts(r, 'https://api.shop.co.uk/')).toBe(true);
    expect(await counts(r, 'https://bank.co.uk/')).toBe(false);
    expect(await counts(r, 'https://notshop.co.uk/')).toBe(false);
  });

  it('as one with another when both get the cookies of one domain', async () => {
    const r = record();
    r.usedByHand('https://www.mail.example.com');
    r.usedByHand('https://docs.example.com');
    cookies = ['.www.mail.example.com'];
    await r.readCookies();
    expect(r.isSame('mail.example.com', 'docs.example.com')).toBe(false);
    cookies = ['.example.com'];
    await r.readCookies();
    expect(r.isSame('mail.example.com', 'docs.example.com:8443')).toBe(true);
    expect(r.isSame('mail.example.com', 'example.org')).toBe(false);
    expect(sameAsKept(profile, 'mail.example.com', 'docs.example.com')).toBe(true);
    expect(sameAsKept(join(profile, 'none'), 'mail.example.com', 'docs.example.com')).toBe(false);
    // Neither this Mac's servers nor what names no site are one with anything else.
    expect(r.isSame('localhost:3000', 'localhost:4000')).toBe(false);
    expect(r.isSame("a site quail can't name", 'mail.example.com')).toBe(false);
  });

  it('by a cookie that is set only after the hand was seen', async () => {
    const r = record();
    r.usedByHand('https://me.school.k12.us');
    cookies = ['.school.k12.us', '.elsewhere.org'];
    expect(await counts(r, 'https://grades.school.k12.us/')).toBe(true);
    expect(await counts(r, 'https://elsewhere.org/')).toBe(false);
  });

  it('when one that was used led there, and then leads no further itself', async () => {
    const r = record();
    r.usedByHand('https://login.example.com');
    r.ledTo('https://app.other.org/in');
    expect(await counts(r, 'https://app.other.org/')).toBe(true);
    expect(r.isUsed('https://login.example.com/')).toBe(true);
    expect(r.isUsed('https://app.other.org/')).toBe(false);
  });

  it('but never a server on this Mac', async () => {
    const r = record();
    r.usedByHand('http://localhost:3000');
    r.usedByHand('http://127.0.0.1:3000');
    expect(await r.among(['http://localhost:3000/', 'http://app.localhost:3000/'])).toEqual([]);
  });

  it('whatever it is called', async () => {
    expect(await counts(record(), 'https://constructor/')).toBe(false);
  });
});

describe('the record', () => {
  it('lasts, for the owner’s eyes only', async () => {
    record().usedByHand('https://example.com');
    expect(statSync(recordFile(profile)).mode & 0o777).toBe(0o600);
    const next = record();
    expect(next.isUsed('https://example.com/')).toBe(true);
    expect(await counts(next, 'https://other.org/')).toBe(false);
  });

  it.each([
    ['is gone', () => rmSync(recordFile(profile))],
    ['is damaged', () => writeFileSync(recordFile(profile), '{"hosts":')],
    ['says something else', () => writeFileSync(recordFile(profile), '{"hosts":{"example.com":"no"},"domains":{}}')],
  ])('counts every site with a cookie when it %s', async (_, spoil) => {
    record();
    writeFileSync(join(profile, 'Cookies'), 'x');
    spoil();
    cookies = ['.example.com', 'only.other.org'];
    const r = record();
    expect(r.isUsed('https://anything.net/')).toBe(true); // not known yet
    expect(await counts(r, 'https://mail.example.com/')).toBe(true);
    expect(await counts(r, 'https://only.other.org/')).toBe(true);
    expect(await counts(r, 'https://anything.net/')).toBe(false);
    cookies = [];
    expect(await counts(record(), 'https://mail.example.com/')).toBe(true);
  });

  it('counts every public site when the cookies can’t be read either, until they can', async () => {
    writeFileSync(join(profile, 'Cookies'), 'x');
    cookies = undefined;
    const r = record();
    expect(await counts(r, 'https://anything.net/')).toBe(true);
    expect(await counts(r, 'http://localhost:3000/')).toBe(false);
    // Nothing was saved that says less.
    expect(() => readFileSync(recordFile(profile))).toThrow();
    cookies = [];
    expect(await counts(r, 'https://anything.net/')).toBe(false);
  });

  it('counts every public site while a used site’s cookies can’t be read', async () => {
    const r = record();
    r.usedByHand('https://example.com');
    cookies = undefined;
    expect(await counts(r, 'https://anything.net/')).toBe(true);
  });
});

it('tells whether the Mac’s web pages come through a proxy', () => {
  const settings = (on: string) => `<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n  SOCKSEnable : 0\n${on}}`;
  expect(usesProxy(settings(''))).toBe(false);
  for (const name of ['HTTPEnable', 'HTTPSEnable', 'SOCKSEnable', 'ProxyAutoConfigEnable', 'ProxyAutoDiscoveryEnable'])
    expect(usesProxy(settings(`  ${name} : 1\n`))).toBe(true);
});
