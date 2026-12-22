// VM-2222: `vibem provision exec <id> -- rm -rf "/opt/old data"` joins the words with spaces and sends the root shell on
// the machine `rm -rf /opt/old data` (provisions.ts, provision exec): an argument with a space, `;`, `*` or `$` is
// split or interpreted, so another command runs as root than the one typed.
// Expected: as `vibem node exec` and `vibem test-machine exec` (shellLine, nodes.ts: "one word is a script as typed,
// several are quoted for `sh -c`").
import type { FetchLike } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';

const ID = '01MAAAAAAAAAAAAAAAAAAAAAAA';
const env = { VIBEM_API: 'http://127.0.0.1:3119', VIBEM_TOKEN: 'fake' }; // secret-scan: allow (fake)

async function sent(argv: string[]): Promise<string> {
  let script = '';
  const fetch = ((_url: string, init?: { body?: string }) => {
    if (init?.body) script = (JSON.parse(init.body) as { command: { script: string } }).command.script;
    const body = { ok: true, exit_code: 0, stdout: '', stderr: '', error: null, timed_out: false, truncated: false };
    return Promise.resolve({
      ok: true,
      status: 200,
      statusText: '',
      headers: new Headers(),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }) as unknown as FetchLike;
  const io = fakeIO({ env, fetch });
  expect(await main(argv, io), io.stderr.join('\n')).toBe(0);
  return script;
}

describe('VM-2222 provision exec', () => {
  it('control: one word is the script as typed', async () => {
    expect(await sent(['provision', 'exec', ID, 'cat /etc/os-release | head -3'])).toBe('cat /etc/os-release | head -3');
  });
  it('several words keep their boundaries', async () => {
    expect(await sent(['provision', 'exec', ID, '--', 'rm', '-rf', '/opt/old data'])).toBe("rm -rf '/opt/old data'");
  });
  it('a script given to a shell stays one argument', async () => {
    // While the bug is there `bash -lc` gets "apt-get" alone and the second command runs outside of it.
    const argv = ['bash', '-lc', 'apt-get update && apt-get install -y jq'];
    expect(await sent(['provision', 'exec', ID, '--', ...argv])).toBe(
      "bash -lc 'apt-get update && apt-get install -y jq'",
    );
  });
});
