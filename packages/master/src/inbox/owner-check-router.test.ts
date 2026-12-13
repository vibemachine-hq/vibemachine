import { describe, expect, it } from 'vitest';
import { classifyOwnerCheck, ownerCheckText, routeOwnerCheck } from './owner-check-router.js';

/** An owner check's context as `waitOwner` writes it. */
function check(steps: string, left: string, verified = ''): { title: string; context: string } {
  return {
    title: 'Owner check needed: VM-1 something',
    context: [
      `## Steps for the owner\n${steps}`,
      `## Evidence\n- Verified in: docker\n- Reference: run log\n- Left for the owner: ${left}`,
      verified ? `## Already verified by run:1\n${verified}` : '',
      'Answer **Done** when it works, or **Failed** with what you saw.',
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}

describe('owner check classification (VM-1761)', () => {
  it.each([
    ['Install the PWA on your phone and wait for a push.', 'the phone'],
    ['Sign in with your GitHub account in the browser and connect the app.', 'OAuth consent'],
    ['Run the installer on the Raspberry Pi 5 and check the service.', 'real Pi'],
    ['Paste your production API key into Settings and send a test message.', 'the key'],
    ['Open the dashboard and tell whether it looks right to you.', 'a look'],
    ['Check that the digest arrives in your Telegram.', 'the chat'],
  ])('keeps a check for the owner: %s', (steps, left) => {
    const c = classifyOwnerCheck(check(steps, left));
    expect(c.who).toBe('owner');
    expect(c.reason).toMatch(/^needs /);
  });

  it.each([
    ['Look at the failed Nightly gate on develop (GitHub Actions) and find why it failed.', 'reading CI logs'],
    ['Create a throwaway repo through the GitHub integration and run the repo_host contract.', 'a live run'],
    ['Run `scripts/host-it.sh`: "3 passed".', 'a host with systemd'],
    ['Run scripts/install-it.sh in a test machine and join a node.', 'a fresh machine'],
  ])('sends a check to the controller: %s', (steps, left) => {
    expect(classifyOwnerCheck(check(steps, left))).toEqual({
      who: 'controller',
      reason: 'it needs no owner device, browser login, credentials or hardware',
    });
  });

  it('reads the steps and what is left, not what the run already verified', () => {
    const c = check('Run `scripts/gitea-it.sh`: "1 passed".', 'docker on a host', 'No phone or hardware here.');
    expect(ownerCheckText(c)).not.toMatch(/phone/);
    expect(classifyOwnerCheck(c).who).toBe('controller');
  });

  it('routes only with controller_first', () => {
    const c = check('Run the gate.', 'CI');
    expect(routeOwnerCheck('controller_first', c)?.who).toBe('controller');
    expect(routeOwnerCheck('owner', c)).toBeNull();
    expect(routeOwnerCheck('off', c)).toBeNull();
  });
});
