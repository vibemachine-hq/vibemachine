// Model picker (task 560): options per query and provider, the custom entry, the note under the field.
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelPicker, modelNote, modelOptions } from './ModelPicker.js';

const ids = (q: string, p?: 'claude' | 'codex') =>
  modelOptions(q, p).map((o) => (o.kind === 'model' ? o.model.id : `custom:${o.id}`));

describe('model picker', () => {
  it('lists the catalog, filters by the typed text and offers a typed unknown id as custom', () => {
    expect(ids('')).toContain('gpt-6-luna');
    expect(ids('', 'claude')).not.toContain('gpt-6-luna');
    // Without a provider every provider's models match, integration ones too (OpenRouter, VM-1313/VM-1338).
    expect(ids('son')).toEqual(['claude-sonnet-5-5', 'openrouter/anthropic/claude-sonnet-5.5', 'custom:son']);
    expect(ids('son', 'claude')).toEqual(['claude-sonnet-5-5', 'custom:son']);
    expect(ids('claude-sonnet-5-5')).toEqual(['claude-sonnet-5-5']);
    expect(ids('sonnet', 'claude')).toEqual(['claude-sonnet-5-5']);
    expect(ids('my-finetune-v2')).toEqual(['custom:my-finetune-v2']);
  });

  it('explains a known model, warns for an unknown one or one of the other provider', () => {
    expect(modelNote('', 'claude')).toBeNull();
    expect(modelNote('opus', 'claude')).toEqual({ text: expect.stringContaining('Claude Opus 5.5'), warn: false });
    expect(modelNote('my-model', 'claude')?.warn).toBe(true);
    expect(modelNote('gpt-6-luna', 'claude')).toEqual({
      text: 'GPT-6 Luna is a Codex model, not Claude',
      warn: true,
    });
  });

  it('renders a closed combobox with the note', () => {
    const html = renderToString(
      <ModelPicker value="claude-haiku-5-5" onChange={() => undefined} provider="claude" label="Model" />,
    );
    expect(html).toContain('role="combobox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Claude Haiku 5.5');
    expect(html).not.toContain('role="listbox"');
  });
});
