// Raw HTTP requests of the CLI (binary bodies, streamed responses) over the WHATWG fetch.
import { API_PREFIX, ApiError } from '@vibem/shared/light';
import type { Context } from './context.js';

/** A raw request with the CLI's credentials; API errors become `ApiError` like the JSON client's. */
export async function raw(
  ctx: Context,
  method: string,
  path: string,
  init: { body?: Uint8Array | AsyncIterable<Uint8Array>; type?: string } = {},
) {
  const f = ctx.io.rawFetch ?? fetch;
  const request: RequestInit & { duplex?: 'half' } = {
    method,
    headers: {
      ...(ctx.settings.token ? { authorization: `Bearer ${ctx.settings.token}` } : {}),
      ...(init.type ? { 'content-type': init.type } : {}),
      'user-agent': 'vibem-cli',
      'x-request-id': ctx.invocation,
    },
    ...(init.body ? { body: init.body as RequestInit['body'] } : {}),
  } as RequestInit & { duplex?: 'half' };
  if (init.body && typeof init.body === 'object' && Symbol.asyncIterator in init.body) request.duplex = 'half';
  const res = await f(`${ctx.settings.api.replace(/\/+$/, '')}${API_PREFIX}${path}`, {
    ...request,
  }).catch((err: unknown) => {
    throw new ApiError(0, 'network_error', `cannot reach ${ctx.settings.api}: ${(err as Error).message}`);
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    throw new ApiError(
      res.status,
      body.error?.code ?? 'error',
      body.error?.message ?? res.statusText,
      body.error?.details,
    );
  }
  return res;
}

/** Streams attachment files to `POST /uploads` (task VM-2106) for `readAttachments`. */
export function attachmentUploader(ctx: Context) {
  return async (data: AsyncIterable<Uint8Array>, name: string, mime: string, _size: number): Promise<string> => {
    const project = ctx.str('project');
    const query = new URLSearchParams({ name, ...(project ? { project } : {}) });
    const res = await raw(ctx, 'POST', `/uploads?${query.toString()}`, { body: data, type: mime });
    return ((await res.json()) as { id: string }).id;
  };
}
