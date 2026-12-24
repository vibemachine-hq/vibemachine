// The probe's WebSocket for tests against a master on plain HTTP: `ws`, as in the real probe (it pings, VM-2434).
import type { ProbeClient } from '@vibem/node';
import { WebSocket } from 'ws';

type Connect = ConstructorParameters<typeof ProbeClient>[0]['connect'];

export const probeWebSocket: Connect = (url, headers) =>
  new WebSocket(url, { headers }) as unknown as ReturnType<Connect>;
