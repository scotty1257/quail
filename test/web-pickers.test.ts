import { describe, expect, it } from 'vitest';
import { pickMode, showsProject } from '../web/src/pickers';

describe("home's pickers", () => {
  it('offers a project for Code alone: a chat and a question have none', () => {
    expect(showsProject('code')).toBe(true);
    expect(showsProject('chat')).toBe(false);
    expect(showsProject('ask')).toBe(false);
  });

  it('keeps the chosen project while the mode still has one', () => {
    expect(pickMode({ mode: 'chat', project: '' }, 'code')).toEqual({ mode: 'code', project: '' });
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'code')).toEqual({ mode: 'code', project: '/srv/quail' });
  });

  it("clears it on the way back to Chat or Ask, so the conversation opens in the server's first folder", () => {
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'chat')).toEqual({ mode: 'chat', project: '' });
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'ask')).toEqual({ mode: 'ask', project: '' });
  });
});
