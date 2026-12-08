#!/usr/bin/env node
// Replays a desktop stream fixture: checks seq is contiguous from 1 and prints each frame with its keys sorted, so the
// same bytes come out on every run. The Swift decoder and the TypeScript reducer are tested against these files.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const streamsDir = join(here, '..', 'test', 'fixtures', 'desktop', 'v1', 'streams');

function argValue(args, flag) {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

/** Copies a value with every object's keys in sorted order, recursively. */
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sortKeys(value[k])]),
  );
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function summarise(frame) {
  const body = frame.event ?? frame.controller;
  const kind = body.type ?? body.kind;
  const detail = [body.text, body.name, body.label, body.reason, body.outcome, body.answer].find(
    (v) => v !== undefined,
  );
  return `${frame.seq} ${kind} ${detail ?? ''}`.trimEnd();
}

function main() {
  const args = process.argv.slice(2);
  const file = argValue(args, '--file') ?? join(streamsDir, `${argValue(args, '--fixture')}.jsonl`);
  if (argValue(args, '--fixture') === undefined && argValue(args, '--file') === undefined) {
    return fail('usage: replay-fixture.mjs --fixture <name> [--json] | --file <path> [--json]');
  }
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .map((text, i) => ({ text, number: i + 1 }))
    .filter((line) => line.text.trim() !== '');
  const frames = [];
  for (const { text, number } of lines) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return fail(`line ${number}: not valid JSON`);
    }
    const expected = frames.length + 1;
    if (frame.seq !== expected) return fail(`line ${number}: seq is ${frame.seq}, expected ${expected}`);
    frames.push(frame);
  }
  for (const frame of frames) {
    if (args.includes('--json')) process.stdout.write(`${JSON.stringify(sortKeys(frame))}\n`);
    else process.stdout.write(`${summarise(frame)}\n`);
  }
}

main();
