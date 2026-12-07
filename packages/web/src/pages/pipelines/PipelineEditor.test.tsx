// Pipeline editor (task VM-1192): command steps are the default; the agent check is the exception, listed apart, and
// its form shows the instruction, inputs to pick, the token cap and the expected token cost.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PipelineStep } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { blankDraft, newStep, type Draft } from './model.js';
import { PipelineEditor } from './PipelineEditor.js';

const P = '01JPROJ0000000000000000001';

function render(draft: Draft, typical: { tokens: number; runs: number } | null = null): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  client.setQueryData(['pipelines', 'typical-usage', P, 'test'], typical ? { mode: 'test', ...typical } : null);
  return renderToString(
    <QueryClientProvider client={client}>
      <PipelineEditor draft={draft} onChange={() => undefined} projectId={P} />
    </QueryClientProvider>,
  );
}

/** Text without tags and entities, for phrases that span elements. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');

describe('pipeline editor steps (VM-1192)', () => {
  it('starts with a command step; the agent check is offered apart, after the script targets', () => {
    const d = blankDraft(false);
    expect(d.steps[0]!.target).toEqual({ node: {} });
    expect(newStep(d.steps, false).target).toEqual({ node: {} });
    const html = render(d);
    expect(html).toContain('aria-label="Command"');
    const commands = html.indexOf('<optgroup label="Commands and deploys">');
    const exception = html.indexOf('<optgroup label="Only when a script cannot check it">');
    expect(commands).toBeGreaterThan(-1);
    expect(exception).toBeGreaterThan(commands);
    expect(html.slice(exception)).toMatch(/^<optgroup[^>]*><option value="agent"/);
    expect(html.slice(commands, exception)).not.toContain('value="agent"');
    expect(html).not.toContain('An agent check starts a run');
  });

  it('shows the agent form: hint, test/research modes, input choices, cap and expected cost', () => {
    const agent: PipelineStep = {
      name: 'check',
      target: { agent: { mode: 'test', instruction: 'Open the page.', inputs: ['URL'], token_cap: 50_000 } },
    };
    const d: Draft = { ...blankDraft(false), vars: { URL: 'https://app.example.com', TAG: '1' }, steps: [agent] };
    const html = render(d, { tokens: 120_000, runs: 6 });
    const t = text(html);
    expect(t).toContain('An agent check starts a run of this project');
    expect(html).toContain('aria-label="Instruction"');
    expect(html).not.toContain('>chat<');
    // Choices: the vars not taken yet (URL already is).
    expect(t).toContain('+ TAG');
    expect(t).not.toContain('+ URL');
    expect(t).toContain(
      "Expected cost: up to 50,000 tokens (the step's cap). A typical test run here uses about 120,000 tokens " +
        '(6 runs, last 30 days): the cap may stop it before it is done.',
    );
  });

  it('offers the earlier steps as input prefixes', () => {
    const agent: PipelineStep = {
      name: 'check',
      target: { agent: { mode: 'test', instruction: 'x', token_cap: 1000 } },
    };
    const build: PipelineStep = { name: 'build', target: { node: {} }, run: 'make' };
    // Two steps start closed; a one-step rollback list opens its step, which sees the main steps.
    const d: Draft = { ...blankDraft(false), steps: [build], rollback_steps: [agent] };
    expect(text(render(d))).toContain('+ build.');
  });
});
