/**
 * The probe's WebSocket to an `https://` master trusting only the master's CA (no host name check: the CA is the
 * master's own). A static import, unlike the node agent's lazy one: the probe is bundled into one CommonJS file
 * (task 504), where `import.meta.url` does not exist.
 */
import { WebSocket, type ClientOptions } from 'ws';
import type { ProbeWebSocket, ProbeWebSocketFactory } from './client.js';

export function probeWebSocketFactory(ca: string): ProbeWebSocketFactory {
  return (url, headers) =>
    new WebSocket(url, {
      headers,
      ca,
      checkServerIdentity: (() => undefined) as unknown as ClientOptions['checkServerIdentity'],
    }) as unknown as ProbeWebSocket;
}
