import { describe, expect, it } from 'vitest';
import { MODES, pickMode, projectFor, showsProject } from '../web/src/pickers';

describe("home's pickers", () => {
  it('offers a project for Code and Work: a chat and a question have none', () => {
    expect(showsProject('code')).toBe(true);
    expect(showsProject('work')).toBe(true);
    expect(showsProject('chat')).toBe(false);
    expect(showsProject('ask')).toBe(false);
  });

  it('starts a conversation in the chosen project only when the mode has one', () => {
    expect(projectFor({ mode: 'code', project: '/srv/quail' })).toBe('/srv/quail');
    expect(projectFor({ mode: 'code', project: '' })).toBe('');
    // A folder that arrives after the mode changed (the app's folder dialog answers late) opens no chat in it.
    expect(projectFor({ mode: 'chat', project: '/srv/quail' })).toBe('');
    expect(projectFor({ mode: 'ask', project: '/srv/quail' })).toBe('');
  });

  it('keeps the chosen project while the mode still has one', () => {
    expect(pickMode({ mode: 'chat', project: '' }, 'code')).toEqual({ mode: 'code', project: '' });
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'code')).toEqual({ mode: 'code', project: '/srv/quail' });
  });

  it("clears it on the way back to Chat or Ask, so the conversation opens in the server's first folder", () => {
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'chat')).toEqual({ mode: 'chat', project: '' });
    expect(pickMode({ mode: 'code', project: '/srv/quail' }, 'ask')).toEqual({ mode: 'ask', project: '' });
  });

  it('says under each choice in the Mode menu what that mode may do', () => {
    expect(MODES.map((m) => [m.label, m.description])).toEqual([
      ['Chat', 'Talk things through; no files.'],
      ['Code', 'Edit files and run commands in a project.'],
      ['Work', 'Documents and research in a folder.'],
      ['Ask', 'One answer, then done.'],
    ]);
  });
});
