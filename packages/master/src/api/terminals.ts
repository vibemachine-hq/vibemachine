/**
 * Terminal routes (SPEC §14.1, task 480): `/terminals` (list, open), `/terminals/:id` (get, close) and the owner's
 * attach WebSocket `/terminals/:id/attach`: binary frames = terminal output (scrollback first), text frames from the
 * client = JSON `{"t":"i","d":"…"}` (input) / `{"t":"r","cols":n,"rows":n}` (resize). Output is acknowledged to the
 * node once the WebSocket handed it to the socket, so a slow browser slows the shell instead of filling memory. The
 * socket ends with the login that opened it (4401, VM-2229); the shell stays open for the next attach.
 */
import { filtersOf, routes, TerminalClientFrame } from '@vibem/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { LiveLogins } from '../auth/live-logins.js';
import { HttpError } from '../errors.js';
import type { TerminalService } from '../terminals/service.js';
import { actorOf } from './actor.js';
import { pageList } from './list.js';
import { registerRoute, type RegisterDeps } from './register.js';

export async function registerTerminalRoutes(
  api: FastifyInstance,
  deps: RegisterDeps,
  terminals: TerminalService,
  logins: LiveLogins,
): Promise<void> {
  registerRoute(api, routes.listTerminals, deps, async ({ query, principal }) =>
    pageList(await terminals.list(), query, principal, {
      filters: filtersOf(routes.listTerminals),
      sort: (t) => [t.started_at, t.id],
    }),
  );
  registerRoute(api, routes.openTerminal, deps, ({ body, principal }) => terminals.open(body, actorOf(principal)));
  registerRoute(api, routes.getTerminal, deps, ({ params }) => terminals.get(params.id.toUpperCase()));
  registerRoute(api, routes.getTerminalHistory, deps, ({ params }) => terminals.history(params.id.toUpperCase()));
  registerRoute(api, routes.closeTerminal, deps, ({ params, principal }) =>
    terminals.close(params.id.toUpperCase(), actorOf(principal)),
  );

  const owner = async (request: FastifyRequest) => {
    const grant = request.principal?.grant;
    if (!grant) throw new HttpError(401, 'unauthorized', 'authentication required');
    if (grant.kind !== 'owner') throw new HttpError(403, 'forbidden', 'terminals are for the owner');
  };
  const attach = (socket: WebSocket, request: FastifyRequest) => {
    const id = (request.params as { id: string }).id.toUpperCase();
    const live = logins.watch(socket, request.principal);
    let handle: Awaited<ReturnType<TerminalService['attach']>> | undefined;
    let closed = false;
    // Credit for output sent before the attach resolved (the scrollback) is returned once the handle exists.
    let owed = 0;
    const ack = (bytes: number) => {
      if (handle) handle.ack(bytes);
      else owed += bytes;
    };
    const queued: TerminalClientFrame[] = [];
    const apply = (frame: TerminalClientFrame) => {
      if (frame.t === 'i') handle!.input(Buffer.from(frame.d, 'utf8'));
      else handle!.resize(frame.cols, frame.rows);
    };
    socket.on('message', (data: Buffer, isBinary: boolean) => {
      if (isBinary || !live()) return;
      let parsed: ReturnType<typeof TerminalClientFrame.safeParse>;
      try {
        parsed = TerminalClientFrame.safeParse(JSON.parse(data.toString('utf8')));
      } catch {
        return;
      }
      if (!parsed.success) return;
      if (handle) apply(parsed.data);
      else queued.push(parsed.data);
    });
    socket.on('close', () => {
      closed = true;
      handle?.close();
    });
    terminals
      .attach(id, {
        data: (chunk) => {
          if (!live()) return;
          socket.send(chunk, { binary: true }, () => ack(chunk.length));
        },
        closed: () => socket.close(1000, 'terminal ended'),
      })
      .then(
        (h) => {
          handle = h;
          if (closed || !live()) return h.close();
          if (owed > 0) h.ack(owed);
          owed = 0;
          for (const f of queued.splice(0)) apply(f);
        },
        (err: unknown) => {
          const status = err instanceof HttpError ? err.statusCode : 500;
          socket.close(status === 404 ? 4404 : 1011, (err as Error).message.slice(0, 120));
        },
      );
  };
  api.route({
    method: 'GET',
    url: '/terminals/:id/attach',
    preValidation: owner,
    handler: async () => {
      throw new HttpError(426, 'bad_request', 'attach with a WebSocket upgrade');
    },
    wsHandler: attach,
  });
}
