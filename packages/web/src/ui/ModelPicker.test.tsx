// Model picker (task 560): options per query and provider, the custom entry, the note under the field.
import { mergeModelCatalog, type ProviderModel } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ModelCatalogContext } from './modelCatalog.js';
import { ModelCatalogProvider, PROVIDER_MODELS_KEY } from './ModelCatalogProvider.js';
import { ModelPicker, modelNote, modelOptions } from './ModelPicker.js';

const ids = (q: string, p?: 'claude' | 'codex') =>
  modelOptions(q, p).map((o) => (o.kind === 'model' ? o.model.id : `custom:${o.id}`));

describe('model picker', () => {
  it('lists the catalog, filters by the typed text and offers a typed unknown id as custom', () => {
    expect(ids('')).toContain('gpt-6-luna');
    expect(ids('', 'claude')).not.toContain('gpt-6-luna');
    // Without a provider every provider's models match (VM-1338).
    expect(ids('son')).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-5', 'custom:son']);
    expect(ids('son', 'claude')).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-5', 'custom:son']);
    expect(ids('claude-sonnet-5-5')).toEqual(['claude-sonnet-5-5']);
    expect(ids('claude-opus-5-6')).toEqual(['claude-opus-5-6']);
    // The alias names the newest Sonnet (VM-2217); both 5.x Sonnets match the word.
    expect(ids('sonnet', 'claude')).toEqual(['claude-sonnet-5-6', 'claude-sonnet-5-5']);
    expect(ids('my-finetune-v2')).toEqual(['custom:my-finetune-v2']);
  });

  it('explains a known model, warns for an unknown one or one of the other provider', () => {
    expect(modelNote('', 'claude')).toBeNull();
    expect(modelNote('opus', 'claude')).toEqual({
      text: 'Claude Opus 5.6 · strongest for hard work · highest cost · default effort medium',
      warn: false,
    });
    expect(modelNote('claude-sonnet-5-6', 'claude')?.text).toContain('Claude Sonnet 5.6');
    expect(modelNote('my-model', 'claude')?.warn).toBe(true);
    expect(modelNote('gpt-6-luna', 'claude')).toEqual({
      text: 'GPT-6 Luna is a Codex model, not Claude',
      warn: true,
    });
  });

  it('says a retired model is retired and names its replacement (VM-1725)', () => {
    expect(ids('', 'codex')).not.toContain('gpt-5.5');
    expect(modelNote('gpt-5.5', 'codex')).toEqual({
      text: 'gpt-5.5 is retired (retired from Codex 2026-10-14) — use gpt-6.2-sol.',
      warn: true,
    });
    expect(modelNote('claude-sonnet-4-5', 'claude')?.text).toMatch(/is retired .* use claude-sonnet-5-6\.$/);
  });

  it('offers a new model the provider lists, marked, without a code change (VM-2218)', () => {
    const models: ProviderModel[] = [
      {
        id: 'claude-nova-9',
        display_name: 'Claude Nova 9',
        created_at: null,
        max_input_tokens: null,
        max_tokens: null,
      },
    ];
    const catalog = mergeModelCatalog(models);
    expect(modelOptions('', 'claude', catalog).at(-1)).toMatchObject({
      kind: 'model',
      model: { id: 'claude-nova-9', hint: 'from the provider' },
    });
    expect(modelOptions('claude-nova-9', 'claude', catalog)).toHaveLength(1);
    // Without the provider's list it is a typed id like any other.
    expect(ids('claude-nova-9', 'claude')).toEqual(['custom:claude-nova-9']);
    const picker = <ModelPicker value="claude-nova-9" onChange={() => undefined} provider="claude" label="Model" />;
    expect(renderToString(picker)).toContain('Not in the model catalog');
    expect(
      renderToString(<ModelCatalogContext.Provider value={catalog}>{picker}</ModelCatalogContext.Provider>),
    ).toContain('Claude Nova 9 · from the provider');
    const client = new QueryClient();
    client.setQueryData(PROVIDER_MODELS_KEY, { checked_at: '2026-12-22T00:00:00.000Z', models });
    expect(
      renderToString(
        <QueryClientProvider client={client}>
          <ModelCatalogProvider>{picker}</ModelCatalogProvider>
        </QueryClientProvider>,
      ),
    ).toContain('Claude Nova 9 · from the provider');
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
