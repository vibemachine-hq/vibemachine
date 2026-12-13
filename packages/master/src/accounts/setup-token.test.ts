// Node choice of Claude "Log in here" (task 545): protocol ≥ 23, a secure channel unless the owner opted out.
import { describe, expect, it } from 'vitest';
import { HttpError } from '../errors.js';
import { SetupTokens, type SetupTokensOptions } from './setup-token.js';

type Nodes = SetupTokensOptions['nodes'];

function make(
  nodes: { id: string; name: string; proto: number | null; secure: boolean }[],
  allowInsecure = false,
  fail?: HttpError,
) {
  const started: string[] = [];
  const fake = {
    connectedNodes: () => nodes.filter((n) => n.proto !== null).map((n) => ({ ...n, status: 'ready' })),
    protocolOf: (id: string) => nodes.find((n) => n.id === id)?.proto ?? null,
    channelSecure: (id: string) => nodes.find((n) => n.id === id)?.secure === true,
    load: (ref: string) => {
      const n = nodes.find((x) => x.id === ref || x.name === ref);
      if (!n) throw new Error('not found');
      return n;
    },
    setupTokenStart: (id: string) => {
      started.push(id);
      if (fail) return Promise.reject(fail);
      return Promise.resolve({ url: 'https://claude.com/oauth/authorize?x', expires_at: new Date().toISOString() });
    },
    setupTokenCode: () => Promise.resolve('sk-ant-oat01-x'),
    setupTokenCancel: () => Promise.resolve(),
  } as unknown as Nodes;
  const svc = new SetupTokens({
    accounts: {} as SetupTokensOptions['accounts'],
    nodes: fake,
    allowInsecure,
    ids: () => '01JZ0000000000000000000001',
  });
  return { svc, started };
}

describe('SetupTokens node choice (task 545)', () => {
  it('picks a secure node of protocol 23; refuses plain ws:// and old nodes with reasons', async () => {
    const { svc, started } = make([
      { id: 'N1', name: 'old', proto: 22, secure: true },
      { id: 'N2', name: 'lan', proto: 23, secure: false },
      { id: 'N3', name: 'pi', proto: 23, secure: true },
    ]);
    await expect(svc.start({}, 'owner')).resolves.toMatchObject({ node_name: 'pi' });
    expect(started).toEqual(['N3']);
    await expect(svc.start({ node: 'old' }, 'owner')).rejects.toMatchObject({
      statusCode: 409,
      details: { reason: 'node_outdated' },
    });
    await expect(svc.start({ node: 'lan' }, 'owner')).rejects.toMatchObject({ details: { reason: 'insecure' } });
  });

  it('only insecure nodes → insecure; none → node_unavailable; the opt-in allows plain ws://', async () => {
    const lan = [{ id: 'N2', name: 'lan', proto: 23, secure: false }];
    await expect(make(lan).svc.start({}, 'o')).rejects.toMatchObject({ details: { reason: 'insecure' } });
    await expect(make([]).svc.start({}, 'o')).rejects.toMatchObject({ details: { reason: 'node_unavailable' } });
    await expect(make(lan, true).svc.start({}, 'o')).resolves.toMatchObject({ node_name: 'lan' });
  });

  it("a node's failure names the node in its details, keeping the node's reason (VM-1853)", async () => {
    const pi = [{ id: 'N3', name: 'pi', proto: 23, secure: true }];
    const fail = new HttpError(502, 'unavailable', 'POST /containers/create: No such image: x', { reason: 'failed' });
    await expect(make(pi, false, fail).svc.start({}, 'o')).rejects.toMatchObject({
      statusCode: 502,
      message: 'POST /containers/create: No such image: x',
      details: { reason: 'failed', node_id: 'N3', node_name: 'pi' },
    });
  });
});
