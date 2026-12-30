import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULTS } from '../src/config';
import { picturesCheck } from '../src/doctor/pictures';

const FILES = [
  'sd-server',
  'model/diffusion-Q8_0.gguf',
  'model/vae.safetensors',
  'model/text-encoder-Q8_0.gguf',
  'model/vision-F16.gguf',
  'model/loras/turbo-8step.safetensors',
];

describe('picturesCheck', () => {
  let folder: string;
  const config = (local = true) => ({
    ...DEFAULTS,
    images: { local, server: join(folder, 'sd-server'), model: join(folder, 'model') },
  });
  const add = (files: string[]) => {
    for (const file of files) writeFileSync(join(folder, file), 'x');
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'quail-doctor-pictures-'));
    mkdirSync(join(folder, 'model/loras'), { recursive: true });
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('names the model when all of it is there', () => {
    add(FILES);
    expect(picturesCheck(config(), 'terminal', 'darwin')).toEqual({
      name: 'Pictures',
      status: 'ok',
      detail: 'drawn on this Mac · model',
    });
  });

  it('is no problem when nothing is set up, and says where the steps are', () => {
    expect(picturesCheck(config(), 'app', 'darwin')).toEqual({
      name: 'Pictures',
      status: 'ok',
      detail: 'not set up — docs/guide/pictures.md has the steps',
    });
  });

  it('warns when only some of it is there, as every drawing then fails', () => {
    add(FILES.filter((file) => file !== 'model/vae.safetensors'));
    const one = picturesCheck(config(), 'terminal', 'darwin');
    expect(one?.status).toBe('warn');
    expect(one?.detail).toBe(`nothing can be drawn: ${join(folder, 'model/vae.safetensors')} is missing`);
    expect(one?.fix).toBe('docs/guide/pictures.md has the steps');

    rmSync(join(folder, 'model/loras/turbo-8step.safetensors'));
    expect(picturesCheck(config(), 'terminal', 'darwin')?.detail).toMatch(
      /vae\.safetensors and 1 more of its files are missing$/,
    );
  });

  it('says nothing where quail does not draw itself', () => {
    expect(picturesCheck(config(false), 'terminal', 'darwin')).toBeUndefined();
    expect(picturesCheck(config(), 'terminal', 'linux')).toBeUndefined();
    expect(picturesCheck(config(), 'web', 'darwin')).toBeUndefined();
  });
});
