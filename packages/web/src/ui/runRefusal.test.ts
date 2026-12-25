// Run start refusals in plain words (VM-1850): what is wrong, what to do and where.
import { describe, expect, it } from 'vitest';
import { plainRefusal, reasonWords, refusalText } from './runRefusal.js';

describe('plainRefusal (VM-1850)', () => {
  const nope = (why: string) => `no node can take the run: pi: ${why}`;

  it('no account for the mode: add a Claude or Codex account, on the Accounts page', () => {
    expect(plainRefusal(nope('no usable claude account (no claude account for dev runs)'))).toEqual({
      text: 'No AI account can take dev runs yet. Add a Claude or Codex account (a subscription sign-in or an API key); runs use whichever provider has one.',
      fix: { href: '/integrations/ai', label: 'Open Accounts' },
    });
    expect(
      plainRefusal(
        nope('no usable codex account (no codex account for test runs (the others are reserved for other modes))'),
      )?.text,
    ).toBe(
      'Every Codex account is reserved for other kinds of runs, so test runs have none. Allow one for test runs, or add another account.',
    );
  });

  it('an account switched off, without a login, at its limit or not signed in on the node', () => {
    expect(plainRefusal(nope('no usable claude account (claude-main disabled)'))?.text).toBe(
      'The Claude account claude-main is switched off. Switch it on, or add another account.',
    );
    expect(plainRefusal(nope('no usable codex account (codex-a invalid)'))?.text).toMatch(
      /^The Codex account codex-a needs a new sign-in/,
    );
    expect(
      plainRefusal(
        nope(
          'no usable claude account (dev runs use only c1 (limits.accounts.dev): c1 limited until 2026-12-14T09:00:00.000Z)',
        ),
      )?.text,
    ).toMatch(
      /^The Claude account c1 reached its usage limit until .+\. Runs start again then, or add a Codex account/,
    );
    expect(plainRefusal(nope('no usable claude account (c1 not usable on this node or project)'))?.text).toBe(
      'The Claude account c1 is not signed in on pi or not allowed for this project. Sign it in on that node, or allow the project.',
    );
  });

  it('no node joined or connected: the Nodes page', () => {
    expect(plainRefusal('no nodes have joined this master')).toEqual({
      text: 'No machine has joined yet: add a node so runs have somewhere to run.',
      fix: { href: '/nodes', label: 'Open Nodes' },
    });
    expect(plainRefusal('no node can take the run: pi: not connected; deck: not connected')?.text).toBe(
      'No node is connected (pi, deck): start the node or check it on the Nodes page.',
    );
  });

  it('simple mode says machine, Build and Check (VM-3031)', () => {
    const simple = (m: string) => plainRefusal(m, 'simple');
    const fix = { href: '/nodes', label: 'Open Machines' };
    expect(simple('no nodes have joined this master')).toEqual({
      text: 'No machine has joined yet: add a machine so runs have somewhere to run.',
      fix,
    });
    expect(simple('no node can take the run: pi: not connected')).toEqual({
      text: 'No machine is connected (pi): start the machine or check it on the Machines page.',
      fix,
    });
    expect(simple(nope('no usable claude account (no claude account for dev runs)'))?.text).toMatch(
      /^No AI account can take Build runs yet\./,
    );
    expect(
      simple(nope('no usable codex account (no codex account for test runs (the others are reserved for other modes))'))
        ?.text,
    ).toMatch(/so Check runs have none\. Allow one for Check runs,/);
    expect(simple(nope('no usable claude account (c1 not usable on this node or project)'))?.text).toMatch(
      /Sign it in on that machine,/,
    );
  });

  it('reasonWords rewords node and run modes, not names and keys', () => {
    const m = "node-1: run limits above the node's max; merge runs use only c1 (limits.accounts.merge)";
    expect(reasonWords(m, 'simple')).toBe(
      "node-1: run limits above the machine's max; Merge in runs use only c1 (limits.accounts.merge)",
    );
    expect(reasonWords(m, 'expert')).toBe(m);
  });

  it('anything else stays as it is (null)', () => {
    expect(plainRefusal(null)).toBeNull();
    expect(plainRefusal('task VM-1 waits: account c (task VM-1 run profile) cannot take the run')).toBeNull();
    expect(plainRefusal(nope('memory: needs 4096 MB, 1024 MB free'))).toBeNull();
  });
});

describe('refusalText (VM-2977)', () => {
  const simple = (m: string) => refusalText(m, 'simple');

  it('simple mode: no machine, offline instead of unreachable or not connected', () => {
    expect(simple('No node can take the run: pi5-master: unreachable.')).toBe(
      'No machine can take the run: pi5-master is offline.',
    );
    expect(simple('no node can take the run: pi: not connected; deck: unreachable')).toBe(
      'No machine can take the run: pi and deck are offline.',
    );
    expect(simple('No nodes have joined this master.')).toBe('No machine has joined yet.');
  });

  it('several reasons keep their details; names and keys with node in them stay', () => {
    expect(
      simple(
        'No node can take the run: node-1: unreachable; node: dev runs not allowed (node setting runtime.allowed_modes); c: no usable claude account (a not usable on this node or project).',
      ),
    ).toBe(
      'No machine can take the run: node-1: offline; node: Build runs not allowed (machine setting runtime.allowed_modes); c: no usable claude account (a not usable on this machine or project).',
    );
  });

  it('expert mode and other messages stay as they are', () => {
    const m = 'No node can take the run: pi: unreachable.';
    expect(refusalText(m, 'expert')).toBe(m);
    expect(simple('Lane B is closed.')).toBe('Lane B is closed.');
  });
});
