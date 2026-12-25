// Unsaved edits of the skill editor, the pipeline editor and the Prompt builder outlive their page (VM-2685).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ConfigDocument, Pipeline } from '@vibem/shared';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONFIG_DRAFT_PREFIX, dropSentTabDraft, readTabJson } from '../ui/drafts.js';
import { blankDraft, draftJson, parseKv } from './pipelines/model.js';
import { pipelineKey, PipelinesPage } from './pipelines/PipelinesPage.js';
import { PromptBuilder } from './prompts/PromptBuilder.js';
import { skillsListKey, type SkillRow } from './skills/model.js';
import { SkillsPanel } from './skills/SkillsPanel.js';

let kept: Map<string, string>;
function keep(drafts: Record<string, unknown>) {
  kept = new Map(
    Object.entries(drafts).map(([k, v]) => [CONFIG_DRAFT_PREFIX + k, typeof v === 'string' ? v : JSON.stringify(v)]),
  );
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    removeItem: (k: string) => void kept.delete(k),
  });
}

function render(el: ReactElement, key: readonly unknown[], data: unknown) {
  const c = new QueryClient();
  c.setQueryData(key, data);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/">{el}</StaticRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('kept edits (VM-2685)', () => {
  const skill = (name: string) =>
    ({
      id: `ID-${name}`,
      version: 2,
      scope: 'global',
      name,
      description: name,
      content: `---\nname: ${name}\ndescription: d\n---\nsaved ${name}\n`,
      files: {},
    }) as unknown as SkillRow;
  const skills = () =>
    render(<SkillsPanel project={null} doc={undefined} configKey={['config']} />, skillsListKey(null), [
      skill('one'),
      skill('two'),
    ]);
  const text = '---\nname: two\ndescription: d\n---\ntyped text\n';

  it('the skill with unsaved text opens again, with the text; a new one too', () => {
    keep({ 'skill:global': { id: 'ID-two', content: text, files: {}, base: {}, replaces: [] } });
    const html = skills();
    expect(html).toContain('aria-label="Skill two"');
    expect(html).toContain('typed text');
    // In the file, not the preview, and as the one view of narrow screens (VM-2792).
    expect(html).toMatch(/<textarea aria-label="SKILL.md"/);
    expect(html).toContain('Save v3');
    expect(html).toContain('All skills');
    expect(html).toMatch(/<section class="[^"]*max-lg:hidden[^"]*" aria-label="Skills"/);
    expect(html).not.toMatch(/<section class="[^"]*max-lg:hidden[^"]*" aria-label="Skill two"/);
    keep({ 'skill:global': { id: null, content: text, files: {}, base: {}, replaces: [] } });
    expect(skills()).toContain('aria-label="New skill"');
    keep({ 'skill:P1': { id: 'ID-two', content: text, files: {}, base: {}, replaces: [] } });
    expect(skills()).not.toContain('typed text');
  });

  it('a pipeline shows its unsaved edits, also a line and a YAML text that cannot be read', () => {
    const draft = { ...blankDraft(true), name: 'deploy', description: 'typed text', vars: parseKv('broken line') };
    const pipeline = { ...blankDraft(true), id: 'PL1', version: 4, project_id: null, name: 'deploy' };
    const page = () =>
      render(
        <PipelinesPage project={null} sub="deploy" />,
        pipelineKey('global', 'deploy'),
        pipeline as unknown as Pipeline,
      );
    keep({ 'pipeline:global:PL1': draftJson({ draft, version: 3, yaml: null }) });
    const html = page();
    expect(html).toContain('typed text');
    expect(html).toContain('broken line');
    expect(html).toContain('data-testid="save-bar"');
    keep({ 'pipeline:global:PL1': draftJson({ draft, version: 3, yaml: 'name: [oops' }) });
    expect(page()).toMatch(/aria-label="Pipeline YAML"[^>]*>name: \[oops</);
    keep({ 'pipeline:global:PL1': 'not JSON' });
    expect(page()).not.toContain('data-testid="save-bar"');
  });

  it('a pipeline changed elsewhere since: the edits stay, the rest is the stored version, and the page says so (VM-2596)', () => {
    const base = { ...blankDraft(true), name: 'deploy', description: 'first' };
    const stored = { ...base, description: 'theirs', vars: { TAG: 'new' }, id: 'PL1', version: 4, project_id: null };
    keep({
      'pipeline:global:PL1': draftJson({ draft: { ...base, description: 'mine' }, version: 3, base, yaml: null }),
    });
    const html = render(<PipelinesPage project={null} sub="deploy" />, pipelineKey('global', 'deploy'), stored);
    expect(html).toContain('changed elsewhere while you edited it (now v4)');
    expect(html).toContain('Now as stored in v4: Variables.');
    expect(html).toMatch(/aria-label="Stored: Description"[^>]*>theirs</);
    expect(html).toMatch(/aria-label="Description"[^>]*>mine</);
    expect(html).toContain('TAG=new');
    // Kept by a build that did not store the base: every field that differs is named.
    keep({ 'pipeline:global:PL1': draftJson({ draft: { ...base, description: 'mine' }, version: 3, yaml: null }) });
    expect(render(<PipelinesPage project={null} sub="deploy" />, pipelineKey('global', 'deploy'), stored)).toContain(
      'Changed there and by you: Description, Variables.',
    );
  });

  it('the Prompt builder shows its unsaved options', () => {
    const doc = { version: 1, data: {}, effective: {}, explain: [] } as unknown as ConfigDocument;
    const page = () => render(<PromptBuilder project={null} doc={doc} />, ['none'], null);
    keep({ 'prompt-builder:global': { draft: { dev: { max_tasks: 3 } }, base: {} } });
    expect(page()).toContain('1 change unsaved');
    keep({});
    expect(page()).not.toContain('unsaved');
  });

  it('what was sent is no draft any more; edits typed since stay', () => {
    keep({ a: { v: 1 } });
    dropSentTabDraft('a', '{"v":0}');
    dropSentTabDraft('a', null);
    expect(readTabJson('a')).toEqual({ v: 1 });
    dropSentTabDraft('a', '{"v":1}');
    expect(readTabJson('a')).toBeNull();
  });
});
