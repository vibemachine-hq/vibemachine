// The repair commands where the web UI cannot help (VM-2880): folded, for Docker and standalone, static on the public
// sign-in page, and shown without a call to the master.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api.js';
import { AuthGate, LoginPage, ME_KEY } from './AuthGate.js';
import { REPAIR } from './RepairHelp.js';

const render = (node: React.ReactNode, client = new QueryClient()) =>
  renderToString(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
const fold = (html: string) => (/<details[\s\S]*<\/details>/.exec(html)?.[0] ?? '').replace(/<\/?span[^>]*>/g, '');

afterEach(() => vi.unstubAllGlobals());

describe('repair help (VM-2880)', () => {
  it('the sign-in card folds the password and token commands for Docker and standalone', () => {
    const help = fold(render(<LoginPage />));
    expect(help).toMatch(/^<details(?![^>]*\bopen\b)[^>]*data-fold="Forgot the password\?"/);
    for (const c of [REPAIR.resetPassword, REPAIR.createToken]) {
      expect(help).toContain(c.docker);
      expect(help).toContain(c.standalone);
    }
  });

  it('the help is the same whatever the master answered: it tells nothing about this installation', () => {
    const client = new QueryClient();
    client.setQueryData(ME_KEY, {
      authenticated: false,
      setup_required: false,
      client_ip: '192.0.2.7',
      install_kind: 'native',
      version: '9.9.9',
    });
    const html = render(<LoginPage />, client);
    expect(html).toContain('192.0.2.7'); // shown before VM-2880 too
    expect(fold(html)).toBe(fold(render(<LoginPage />)));
  });

  it('"Cannot reach the master" folds the log and doctor commands, without a call to the master', async () => {
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    const client = new QueryClient();
    await client
      .fetchQuery({
        queryKey: ME_KEY,
        queryFn: () => Promise.reject(new ApiError(0, 'network_error', 'Failed to fetch')),
        retry: false,
      })
      .catch(() => undefined);
    // Rendered as an observer that does not mount: the stored failure is what the gate shows.
    client.setQueryDefaults(ME_KEY, { retryOnMount: false });
    const html = render(<AuthGate>{() => <p>the app</p>}</AuthGate>, client);
    expect(html).toContain('Cannot reach the master');
    expect(html).not.toContain('the app');
    const help = fold(html);
    expect(help).toMatch(/^<details(?![^>]*\bopen\b)/);
    for (const c of [REPAIR.log, REPAIR.doctor]) {
      expect(help).toContain(c.docker);
      expect(help).toContain(c.standalone);
    }
    expect(fetched).not.toHaveBeenCalled();
  });
});
