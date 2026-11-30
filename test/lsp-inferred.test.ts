import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasTsConfig, highConfidenceErrors } from '../src/lsp/inferred';
import type { Diagnostic } from '../src/lsp/protocol';

const diag = (code: number, message: string): Diagnostic => ({
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
  severity: 1,
  source: 'ts',
  code,
  message,
});

describe('hasTsConfig', () => {
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-inferred-'));
    mkdirSync(join(dir, 'src', 'handlers'), { recursive: true });
    return dir;
  };

  it('is false when no folder above the file has a tsconfig.json or jsconfig.json', () => {
    const dir = project();
    expect(hasTsConfig(join(dir, 'src', 'handlers', 'users.js'))).toBe(false);
  });

  it('finds a tsconfig.json or jsconfig.json in any folder above the file, as the server does', () => {
    const ts = project();
    writeFileSync(join(ts, 'tsconfig.json'), '{}');
    expect(hasTsConfig(join(ts, 'src', 'handlers', 'users.js'))).toBe(true);

    const js = project();
    writeFileSync(join(js, 'src', 'jsconfig.json'), '{}');
    expect(hasTsConfig(join(js, 'src', 'handlers', 'users.js'))).toBe(true);
    expect(hasTsConfig(join(js, 'index.js'))).toBe(false);
  });
});

describe('highConfidenceErrors', () => {
  it('keeps errors that are almost always real bugs', () => {
    const real = [
      diag(1005, "';' expected."),
      diag(2304, "Cannot find name 'ConflictError'."),
      diag(2552, "Cannot find name 'usrs'. Did you mean 'users'?"),
      diag(2554, 'Expected 2 arguments, but got 1.'),
      diag(2555, 'Expected at least 2 arguments, but got 1.'),
      diag(2305, "Module '\"../errors.ts\"' has no exported member 'ConflictError'."),
      diag(2724, "'\"../errors.ts\"' has no exported member named 'ConflictErr'. Did you mean 'ConflictError'?"),
      diag(2614, "Module '\"./a\"' has no exported member 'b'. Did you mean to use 'import b from \"./a\"' instead?"),
      diag(2307, "Cannot find module './missing.js' or its corresponding type declarations."),
      diag(2307, "Cannot find module '../lib/db' or its corresponding type declarations."),
      diag(2339, "Property 'nothere' does not exist on type '{ has(field: any, value: any): boolean; }'."),
      diag(2551, "Property 'lenght' does not exist on type 'string[]'. Did you mean 'length'?"),
    ];
    expect(highConfidenceErrors(real)).toEqual(real);
  });

  it('drops strictness and missing-types noise the project never asked for', () => {
    const noise = [
      diag(18048, "'req.user' is possibly 'undefined'."),
      diag(2591, "Cannot find name 'node:test'. Do you need to install type definitions for node?"),
      diag(2353, "Object literal may only specify known properties, and 'c' does not exist in type '{ a: number; }'."),
      diag(7006, "Parameter 'req' implicitly has an 'any' type."),
      diag(2345, "Argument of type 'null' is not assignable to parameter of type 'string | undefined'."),
      diag(2307, "Cannot find module 'express' or its corresponding type declarations."),
      diag(2339, "Property 'q' does not exist on type '{}'."),
    ];
    expect(highConfidenceErrors(noise)).toEqual([]);
  });

  it('drops diagnostics without a numeric code', () => {
    expect(highConfidenceErrors([{ ...diag(0, 'something'), code: undefined }])).toEqual([]);
    expect(highConfidenceErrors([{ ...diag(0, "Cannot find name 'x'."), code: '2304' }])).toHaveLength(1);
  });
});
