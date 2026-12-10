// Image pull and tag over the Engine API (task VM-298) against a fake daemon on a unix socket: the query, the
// X-Registry-Auth header, and a failure reported inside the 200 progress stream.
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerEngine } from './engine.js';

describe('DockerEngine images (VM-298)', () => {
  let dir: string;
  let daemon: Server;
  let seen: { method: string; url: string; auth: string | undefined }[];
  let engine: DockerEngine;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibem-engine-'));
    seen = [];
    daemon = createServer((req, res) => {
      seen.push({ method: req.method!, url: req.url!, auth: req.headers['x-registry-auth'] as string | undefined });
      const url = new URL(req.url!, 'http://d');
      if (url.pathname === '/images/create') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url.searchParams.get('tag') === 'missing') {
          res.end('{"status":"Pulling"}\n{"errorDetail":{"message":"manifest unknown"},"error":"manifest unknown"}\n');
        } else res.end('{"status":"Pulling"}\n{"status":"Downloaded newer image"}\n');
        return;
      }
      if (url.pathname.endsWith('/json')) {
        const known = decodeURIComponent(url.pathname) === '/images/vibemachine-run:prod-1/json';
        res.writeHead(known ? 200 : 404, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(known ? { Id: 'sha256:x' } : { message: 'No such image' }));
      }
      if (url.pathname.endsWith('/tag')) return void res.writeHead(201).end();
      res.writeHead(404).end('{}');
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'd.sock'), resolve));
    engine = new DockerEngine({ socketPath: join(dir, 'd.sock') });
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('pulls repo:tag with the auth header; a stream error rejects; tag and exists', async () => {
    await engine.imagePull('registry.example.com:5000/team/vibemachine-run:prod-1', 'AUTH');
    expect(seen[0]).toEqual({
      method: 'POST',
      url: '/images/create?fromImage=registry.example.com%3A5000%2Fteam%2Fvibemachine-run&tag=prod-1',
      auth: 'AUTH',
    });
    await expect(engine.imagePull('registry.example.com:5000/team/x:missing')).rejects.toThrow(
      'pull registry.example.com:5000/team/x:missing: manifest unknown',
    );
    expect(seen[1]!.auth).toBeUndefined();
    await engine.imagePull('alpine');
    expect(seen[2]!.url).toBe('/images/create?fromImage=alpine&tag=latest');
    await engine.imageTag('r/ns/vibemachine-run:prod-1', 'vibemachine-run:prod-1');
    expect(seen[3]!.url).toBe('/images/r%2Fns%2Fvibemachine-run%3Aprod-1/tag?repo=vibemachine-run&tag=prod-1');
    expect(await engine.imageExists('vibemachine-run:prod-1')).toBe(true);
    expect(await engine.imageExists('vibemachine-run:prod-2')).toBe(false);
  });

  it('pulls a reference pinned by digest by its digest (VM-62)', async () => {
    const digest = `sha256:${'a'.repeat(64)}`;
    await engine.imagePull(`ghcr.io/vibemachine-hq/vibemachine-run:v0.5.0@${digest}`);
    await engine.imagePull(`localhost:5000/vibemachine@${digest}`);
    expect(seen.map((s) => s.url)).toEqual([
      `/images/create?fromImage=ghcr.io%2Fvibemachine-hq%2Fvibemachine-run&tag=${encodeURIComponent(digest)}`,
      `/images/create?fromImage=localhost%3A5000%2Fvibemachine&tag=${encodeURIComponent(digest)}`,
    ]);
  });
});
