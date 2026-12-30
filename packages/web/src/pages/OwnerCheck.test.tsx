// Owner checks in the inbox (task VM-139): steps as a checklist, what the run verified, Done / Failed with a note.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BuildText,
  OwnerCheckAnswer,
  OwnerChecklist,
  buildBlocks,
  ownerCheckParts,
  splitArtifactIds,
  stepsOf,
  TestedBox,
} from './OwnerCheck.js';

// As `TaskService.waitOwner` writes it (packages/master/src/tasks/service.ts).
const CONTEXT = [
  '## Steps for the owner\n1. Run `scripts/gitea-it.sh` on the host\n   (needs Docker)\n2. Open http://10.0.1.5:3100 and log in\n- Проверьте, что 日本語 видно',
  '## Already verified by run:01ABC\nUnit tests and the e2e on fixtures.',
  'Answer **Done** when it works, or **Failed** with what you saw: the task is verified or goes back to ready with your note.',
].join('\n\n');

const ARTIFACT = '01M9TESTARTFACT00000000000';
const box = (context: string) => {
  const client = new QueryClient();
  client.setQueryData(['artifacts', 'one', ARTIFACT], { id: ARTIFACT, name: 'join.log' });
  return renderToString(
    <QueryClientProvider client={client}>
      <TestedBox parts={ownerCheckParts(context)} />
    </QueryClientProvider>,
  );
};
const text = (html: string) => html.replace(/<[^>]+>/g, '');

describe('owner checks (task VM-139)', () => {
  it('parses steps (continuations joined), what was verified, and drops the answer hint', () => {
    const p = ownerCheckParts(CONTEXT);
    expect(p.steps).toEqual([
      'Run `scripts/gitea-it.sh` on the host\n(needs Docker)',
      'Open http://10.0.1.5:3100 and log in',
      'Проверьте, что 日本語 видно',
    ]);
    expect(p.verified).toEqual({ by: 'run:01ABC', text: 'Unit tests and the e2e on fixtures.' });
    expect(p.rest).toBe('');
  });

  it('plain lines are steps; a context without the sections stays as it is', () => {
    expect(stepsOf('open the app\n\ncheck the header\n')).toEqual(['open the app', 'check the header']);
    expect(stepsOf('- [ ] one\n- [x] two')).toEqual(['one', 'two']);
    expect(ownerCheckParts('Please look at the dashboard.')).toEqual({
      steps: [],
      verified: null,
      build: null,
      evidence: null,
      cannot: null,
      rest: 'Please look at the dashboard.',
    });
  });

  it('renders a checklist while open, read-only once answered', () => {
    const parts = ownerCheckParts(CONTEXT);
    const open = renderToString(<OwnerChecklist item={{ id: 'I1', status: 'open' }} parts={parts} />);
    expect(open.match(/type="checkbox"/g)).toHaveLength(3);
    expect(open).toContain('0 of 3 checked');
    const done = renderToString(<OwnerChecklist item={{ id: 'I1', status: 'answered' }} parts={parts} />);
    expect(done.match(/disabled=""/g)).toHaveLength(3);
    expect(done).toContain('3 steps');
  });

  it('run evidence (VM-1662): where it was checked and what is left, above the steps', () => {
    const evidence = [
      '## Evidence',
      '- Verified in: test_machine',
      `- Reference: artifact ${ARTIFACT} (journal of the join)`,
      '- Left for the owner: real Pi',
    ].join('\n');
    const p = ownerCheckParts(`${CONTEXT.replace('## Already', `${evidence}\n\n## Already`)}`);
    expect(p.evidence).toEqual({
      verifiedIn: 'test_machine',
      reference: `artifact ${ARTIFACT} (journal of the join)`,
      why: null,
      left: 'real Pi',
    });
    expect(p.rest).toBe('');
    // One box (VM-2813): what was tested, what is left, the evidence by its name.
    const html = box(`${evidence}\n\n${CONTEXT}`);
    expect(text(html)).toBe(
      'Tested by the run: in a test machine. Unit tests and the e2e on fixtures.' +
        'Left for you: real PiEvidence: artifact join.log (journal of the join)',
    );
    expect(html).toContain(`href="/api/v1/artifacts/${ARTIFACT}/content"`);

    const none =
      '## Evidence\n- Verified in: none\n- Why not: needs the USB camera on the host\n- Left for the owner: the camera';
    expect(text(box(none))).toBe('Not tested by the run: needs the USB camera on the hostLeft for you: the camera');
    // Items made before the evidence section, and what the controller tested.
    expect(text(box('## Already verified by controller:global\nThe API.'))).toBe('Tested by the controller: The API.');
    // A run's id is no artifact.
    expect(splitArtifactIds(`run ${ARTIFACT} lines 3-9`)).toEqual([`run ${ARTIFACT} lines 3-9`]);
    expect(splitArtifactIds(`run ${ARTIFACT}, artifact ${ARTIFACT}`)).toEqual([
      `run ${ARTIFACT}, artifact `,
      { artifact: ARTIFACT },
    ]);
    // An unknown place is not evidence: the section stays as text.
    expect(ownerCheckParts('## Evidence\n- Verified in: vibes').evidence).toBeNull();
  });

  it('Done and Failed buttons with the note field', () => {
    const out = renderToString(<OwnerCheckAnswer busy={false} onAnswer={() => {}} />);
    expect(out).toContain('Done — it works');
    expect(out).toContain('Failed');
    expect(out).toContain('What you saw (needed for Failed)');
  });

  it('the build section (VM-276): where the work is and its commands with a Copy button', () => {
    const build = [
      '## How to get this build',
      'Not merged yet: the work is on the run branch, pushed 2026-12-01 18:20 UTC.',
      '- `workspace`: branch `vibem/run-01ABC` at `0123456789ab` (3 commits)',
      '',
      'Test it without touching your checkout — in your clone of each repo:',
      '```sh',
      'git fetch origin vibem/run-01ABC && git worktree add --detach /tmp/vm-35-workspace FETCH_HEAD',
      'cd /tmp/vm-35-workspace   # install, then the steps above; afterwards:',
      'git worktree remove /tmp/vm-35-workspace',
      '```',
    ].join('\n');
    const ctx = CONTEXT.replace('\n\nAnswer **Done**', `\n\n${build}\n\nAnswer **Done**`);
    const p = ownerCheckParts(ctx);
    expect(p.steps).toHaveLength(3);
    expect(p.rest).toBe('');
    expect(p.build?.commands).toBe(
      'git fetch origin vibem/run-01ABC && git worktree add --detach /tmp/vm-35-workspace FETCH_HEAD\n' +
        'cd /tmp/vm-35-workspace   # install, then the steps above; afterwards:\n' +
        'git worktree remove /tmp/vm-35-workspace',
    );
    expect(p.build?.text).toMatch(/^Not merged yet[\s\S]*in your clone of each repo:$/);
    const html = renderToString(<OwnerChecklist item={{ id: 'I1', status: 'open' }} parts={p} />);
    expect(html).toContain('How to get this build');
    expect(html).toContain('Copy');
    // Merged: text only, no commands.
    const merged = ownerCheckParts(
      CONTEXT.replace(
        '\n\nAnswer **Done**',
        '\n\n## How to get this build\nNow in `main` at `fedcba987654`.\n\nAnswer **Done**',
      ),
    );
    expect(merged.build).toEqual({ text: 'Now in `main` at `fedcba987654`.', commands: null });
    // Inline code renders as code, without the backticks (VM-315).
    const mergedHtml = renderToString(<OwnerChecklist item={{ id: 'I1', status: 'open' }} parts={merged} />);
    expect(mergedHtml).toContain('<code');
    expect(mergedHtml).toContain('>main</code>');
    expect(mergedHtml).not.toContain('`');
    const failed = renderToString(
      <BuildText text="Until it is, the run was asked to commit and push (`vibem run push`)." />,
    );
    expect(failed).toContain('>vibem run push</code>');
    expect(failed).not.toContain('`');
  });
});

describe('buildBlocks (VM-637)', () => {
  it('turns the repo lines into a list and keeps the other lines as paragraphs', () => {
    const text = [
      'Not merged yet: the work is on the run branch.',
      '- `workspace`: branch `b` at `0123` (3 commits)',
      '- `internal`: branch `b` at `4567` (1 commit)',
      '',
      'Test it without touching your checkout:',
    ].join('\n');
    expect(buildBlocks(text)).toEqual([
      { kind: 'text', text: 'Not merged yet: the work is on the run branch.' },
      {
        kind: 'list',
        items: ['`workspace`: branch `b` at `0123` (3 commits)', '`internal`: branch `b` at `4567` (1 commit)'],
      },
      { kind: 'text', text: 'Test it without touching your checkout:' },
    ]);
  });
});
