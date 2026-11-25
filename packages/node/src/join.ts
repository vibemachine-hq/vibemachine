import { API_PREFIX, type NodeHelloInfo, type NodeJoined } from '@vibem/shared';

export interface JoinOptions {
  /** Master base URL, e.g. `http://10.0.1.140:3100`. */
  master: string;
  /** Single-use join token from `vibem node token create`. */
  joinToken: string;
  name: string;
  hello: NodeHelloInfo;
  fetch?: typeof fetch;
}

/** Thrown when the master refuses the join (status + API error code). */
export class JoinError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'JoinError';
  }
}

/** `POST /nodes/join`: trades the join token for the node and its node token (SPEC §3.3). */
export async function joinMaster(opts: JoinOptions): Promise<NodeJoined> {
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${opts.master.replace(/\/+$/, '')}${API_PREFIX}/nodes/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'vibem-node' },
    body: JSON.stringify({ token: opts.joinToken, name: opts.name, hello: opts.hello }),
  });
  const body = (await res.json().catch(() => ({}))) as NodeJoined & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    throw new JoinError(res.status, body.error?.code ?? 'error', body.error?.message ?? `join failed (${res.status})`);
  }
  return body;
}

/** The node channel URL for a master base URL (`http` → `ws`, `https` → `wss`). */
export function nodeChannelUrl(master: string): string {
  const url = new URL(`${master.replace(/\/+$/, '')}${API_PREFIX}/nodes/ws`);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}
