import { describe, expect, it } from 'vitest';
import { isLocalHost, startOllama } from '../src/ollamastart';

describe('startOllama', () => {
  it('only starts servers on this machine', async () => {
    expect(isLocalHost('http://127.0.0.1:11434')).toBe(true);
    expect(isLocalHost('localhost:11434')).toBe(true);
    expect(isLocalHost('http://gpu-box.lan:11434')).toBe(false);
    expect(await startOllama('http://gpu-box.lan:11434')).toBe(false);
  });
});
