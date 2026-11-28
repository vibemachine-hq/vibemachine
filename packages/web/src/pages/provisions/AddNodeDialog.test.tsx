// Add node (task 422): the dialog's two methods, the bootstrap line and the manual Docker command.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AddNodeDialog, bootstrapLine, manualCommand, OWNER_STEPS } from './AddNodeDialog.js';

describe('Add node dialog (task 422)', () => {
  it('the bootstrap line is fetched over plain HTTP from the master address', () => {
    expect(bootstrapLine('https://vm.lan:3100', '/bootstrap/vbp_x')).toBe(
      'curl -fsSL http://vm.lan:3100/bootstrap/vbp_x | sudo sh',
    );
    expect(bootstrapLine('http://10.0.1.140:3100', '/bootstrap/t')).toBe(
      'curl -fsSL http://10.0.1.140:3100/bootstrap/t | sudo sh',
    );
  });

  it('the manual command joins over TLS pinned to the CA when the master has one', () => {
    const tls = manualCommand('http://10.0.1.140:3100', { secret: 'vbm_join', ca_fingerprint: 'sha256:ab' });
    expect(tls).toContain('VIBEM_MASTER_URL=https://10.0.1.140:3100 VIBEM_JOIN_TOKEN=vbm_join');
    expect(tls).toContain('VIBEM_JOIN_CA_SHA256=sha256:ab');
    expect(tls).toContain('docker compose -p vibem-node --profile node up -d --build');
    expect(tls.split('\n')[0]).toBe('sudo install -d -o 1000 -g 1000 /var/lib/vibemachine/node');
    const plain = manualCommand('http://10.0.1.140:3100', { secret: 'vbm_join', ca_fingerprint: null });
    expect(plain).toContain('VIBEM_MASTER_URL=http://10.0.1.140:3100 VIBEM_JOIN_TOKEN=vbm_join \\');
    expect(plain).not.toContain('CA_SHA256');
  });

  it('opens on the autonomous method with the owner steps and the bootstrap form', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/nodes">
          <AddNodeDialog onClose={() => undefined} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Add node');
    expect(html).toContain('Autonomous (recommended)');
    expect(html).toContain('Manual');
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Autonomous/);
    for (const step of OWNER_STEPS) expect(html).toContain(step.replace(/'/g, '&#x27;').slice(0, 30));
    expect(html).toContain('Create bootstrap line');
    expect(html).not.toContain('Create join token');
  });
});
