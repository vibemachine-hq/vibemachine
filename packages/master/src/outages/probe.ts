/**
 * Whether an outside service answers at all (task VM-3123). Not a health check: any answer — a 401, a 404, a wrong
 * certificate — means the server is there and a run's own error says more. Down is no connection, no answer in time,
 * or a gateway saying that what is behind it does not answer (502, 503, 504). No credential is ever sent.
 */
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';

export const SERVICE_PROBE_TIMEOUT_MS = 15_000;

/** `error: null` = it answers. */
export interface ProbeResult {
  error: string | null;
}
/** Probes an `http(s)://…` URL or `ssh://host:port`. Never rejects. */
export type ServiceProbe = (url: string) => Promise<ProbeResult>;

const GATEWAY_DOWN = new Set([502, 503, 504]);

/** What a failed connection says, without the address (the card names the service). */
function connectError(err: NodeJS.ErrnoException): string {
  switch (err.code) {
    case 'ECONNREFUSED':
      return 'connection refused';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'the connection was cut before an answer';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
    case 'EHOSTDOWN':
      return 'host unreachable';
    case 'ETIMEDOUT':
      return 'the connection timed out';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'its host name could not be resolved';
    default:
      return err.message || err.code || 'no connection';
  }
}

export function probeService(timeoutMs = SERVICE_PROBE_TIMEOUT_MS): ServiceProbe {
  const late = `no answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s`;
  return (target) =>
    new Promise((resolve) => {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        return resolve({ error: null }); // Not ours to judge.
      }
      let close = () => {};
      const timer = setTimeout(() => done(late), timeoutMs);
      timer.unref();
      function done(error: string | null) {
        clearTimeout(timer);
        close();
        resolve({ error });
      }
      if (url.protocol === 'ssh:') {
        const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 22) });
        close = () => socket.destroy();
        // The server speaks first (RFC 4253 §4.2): a port that accepts and stays silent is a hung server.
        socket.once('data', () => done(null));
        socket.once('end', () => done('the connection was closed before an answer'));
        socket.on('error', (err) => done(connectError(err)));
        return;
      }
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      const req = send(url, {
        method: 'GET',
        headers: { 'user-agent': 'git/2 (vibemachine)', accept: '*/*' },
        agent: false,
        // Only whether it answers: nothing is sent or trusted, and a private CA is the run's business.
        rejectUnauthorized: false,
      });
      close = () => req.destroy();
      req.once('response', (res) => {
        const status = res.statusCode ?? 0;
        res.on('error', () => undefined);
        done(GATEWAY_DOWN.has(status) ? `HTTP ${status}` : null);
      });
      req.on('error', (err) => done(connectError(err)));
      req.end();
    });
}
