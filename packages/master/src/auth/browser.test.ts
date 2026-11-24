import { describe, expect, it } from 'vitest';
import { BrowserGuard } from './browser.js';

describe('BrowserGuard.isKnownHost (DNS rebinding, task 122)', () => {
  const guard = new BrowserGuard({ publicHosts: ['MyAgent.local', 'vibe.example.com.'] });

  it('accepts IP literals, localhost and configured names, with or without port', () => {
    for (const host of [
      '10.0.1.5',
      '10.0.1.5:3100',
      '[::1]:3100',
      '[fd00::1]',
      'localhost',
      'LOCALHOST:3100',
      'myagent.local:3100',
      'vibe.example.com',
      'vibe.example.com.:443',
    ]) {
      expect(guard.isKnownHost(host), host).toBe(true);
    }
  });

  it('rejects other names and malformed hosts', () => {
    for (const host of [
      undefined,
      '',
      'rebind.evil.example',
      'evil.example:3100',
      'localhost.evil.example',
      'a@10.0.1.5',
      'myagent.local.evil',
    ]) {
      expect(guard.isKnownHost(host), String(host)).toBe(false);
    }
  });
});

describe('BrowserGuard.isAllowedOrigin (CSRF / cross-site WebSocket, task 121)', () => {
  const guard = new BrowserGuard({ allowedOrigins: ['http://localhost:5173'] });

  it('allows a missing Origin (non-browser clients) and the same origin', () => {
    expect(guard.isAllowedOrigin(undefined, '10.0.1.5:3100', 'http')).toBe(true);
    expect(guard.isAllowedOrigin('http://10.0.1.5:3100', '10.0.1.5:3100', 'http')).toBe(true);
    expect(guard.isAllowedOrigin('http://MyAgent.local:3100', 'myagent.local:3100', 'http')).toBe(true);
    expect(guard.isAllowedOrigin('https://vibe.example.com', 'vibe.example.com', 'https')).toBe(true);
    expect(guard.isAllowedOrigin('https://vibe.example.com', 'vibe.example.com:443', 'https')).toBe(true);
    expect(guard.isAllowedOrigin('http://[::1]:3100', '[::1]:3100', 'http')).toBe(true);
  });

  it('allows configured origins', () => {
    expect(guard.isAllowedOrigin('http://localhost:5173', 'localhost:3100', 'http')).toBe(true);
  });

  it('rejects foreign, null, non-http and port/scheme-mismatched origins', () => {
    expect(guard.isAllowedOrigin('http://evil.example', '10.0.1.5:3100', 'http')).toBe(false);
    expect(guard.isAllowedOrigin('null', '10.0.1.5:3100', 'http')).toBe(false);
    expect(guard.isAllowedOrigin('file://', 'localhost:3100', 'http')).toBe(false);
    expect(guard.isAllowedOrigin('http://10.0.1.5:3101', '10.0.1.5:3100', 'http')).toBe(false);
    expect(guard.isAllowedOrigin('http://vibe.example.com', 'vibe.example.com', 'https')).toBe(false);
    expect(guard.isAllowedOrigin('http://localhost:5174', 'localhost:3100', 'http')).toBe(false);
    expect(guard.isAllowedOrigin('http://evil.example', undefined, 'http')).toBe(false);
  });
});
