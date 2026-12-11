import { describe, expect, it } from 'vitest';
import { isLocalHost } from '../src/util/http';

describe('isLocalHost', () => {
  it('accepts addresses on this machine, with or without a scheme', () => {
    for (const h of [
      'http://127.0.0.1:8081/v1',
      'http://127.0.1.1:8000',
      'localhost:11434',
      'http://localhost/v1',
      'http://[::1]:8080/v1',
      '0.0.0.0:11434',
    ])
      expect(isLocalHost(h), h).toBe(true);
  });
  it('rejects other hosts and anything it cannot parse', () => {
    for (const h of [
      'https://openrouter.ai/api/v1',
      'http://gpu-box.lan:11434',
      'http://192.168.1.5:8000',
      'http://127.0.0.1.example.com/v1',
      'http://localhost.evil.com',
      '',
      'http://[bad',
    ])
      expect(isLocalHost(h), h).toBe(false);
  });
});
