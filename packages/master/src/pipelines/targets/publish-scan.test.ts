import { describe, expect, it } from 'vitest';
import { addedPrivateAddresses, addedSecrets } from './publish-scan.js';

const MARK = ['secret-scan', ': allow (fake)'].join('');
const diff = (file: string, hunks: string) =>
  `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n${hunks}`;
const added = (...lines: string[]) =>
  `@@ -0,0 +1${lines.length === 1 ? '' : `,${lines.length}`} @@\n+${lines.join('\n+')}\n`;
const found = (...lines: string[]) => addedPrivateAddresses(diff('a.txt', added(...lines)), []).map((a) => a.address);

describe('addedPrivateAddresses (VM-3119)', () => {
  it('names private, shared and link-local addresses, not public ones, versions or longer numbers', () => {
    expect(found('10.0.1.2 172.16.0.1 172.31.9.9 192.168.77.7 100.64.0.1 169.254.1.1')).toHaveLength(6);
    expect(
      found('8.8.8.8 172.15.0.1 172.32.0.1 192.0.2.4 127.0.0.1 100.63.0.1 10.0.0 1.10.0.0.1 10.0.0.1.2 10.0.0.256'),
    ).toEqual([]);
    expect(found('http://10.0.1.2:3000/x', 'at 10.0.1.3.')).toEqual(['10.0.1.2', '10.0.1.3']);
  });

  it('counts lines in the new file, reads content that looks like a header, and leaves removed lines alone', () => {
    const text =
      diff('b/c d.txt\t', '@@ -3,2 +3 @@ ctx\n-10.0.1.9\n--- a/x\n+++ 10.0.1.1\n@@ -9,0 +20,2 @@\n+ok\n+10.0.1.2\n') +
      diff('e.txt', '@@ -1 +0,0 @@\n-10.0.1.8\n');
    expect(addedPrivateAddresses(text, []).map((a) => [a.file, a.line, a.address])).toEqual([
      ['b/c d.txt', 3, '10.0.1.1'],
      ['b/c d.txt', 21, '10.0.1.2'],
    ]);
  });

  it('leaves out what allow names, by address or fingerprint, and lines with an allow marker', () => {
    const text = diff('a.txt', added('10.0.1.1', '10.0.1.2', `10.0.1.3 # ${MARK}`, '10.0.1.4'));
    expect(addedPrivateAddresses(text, ['10.0.1.1', '*:a.txt:private-address:2']).map((a) => a.fingerprint)).toEqual([
      '*:a.txt:private-address:4',
    ]);
  });
});

it('addedSecrets: added lines the redactor changes, never with their text', () => {
  const text = diff('a.txt', added('fine', 'key = hunter22')); // secret-scan: allow (fake)
  const redact = (t: string) => t.replace('hunter22', '[REDACTED]'); // secret-scan: allow (fake)
  const finding = { file: 'a.txt', line: 2, fingerprint: '*:a.txt:known-secret:2' };
  expect(addedSecrets(text, [], redact)).toEqual([finding]);
  expect(addedSecrets(text, [finding.fingerprint], redact)).toEqual([]);
});
