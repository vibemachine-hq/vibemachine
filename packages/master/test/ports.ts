import { createServer } from 'node:net';

/** Test ports reserved for VibeMachine (CLAUDE.md rule 2): 3101–3119. Returns the first free one. */
export async function freeTestPort(from = 3101, to = 3119): Promise<number> {
  for (let port = from; port <= to; port++) {
    if (await isFree(port)) return port;
  }
  throw new Error(`no free test port in ${from}..${to}`);
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host: '127.0.0.1', exclusive: true }, () => srv.close(() => resolve(true)));
  });
}
