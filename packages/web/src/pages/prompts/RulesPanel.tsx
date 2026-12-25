/**
 * Rules (VM-1735, SPEC §6.3.2; Settings › Rules and Project › Settings › Rules): the run instructions of a layer in
 * one place — the rules of every run and of dev, test and merge runs, each a versioned prompt (`rules`,
 * `rules.<mode>`) with Save new version, the version history with diffs and Revert (confirmed). A project shows the
 * global rules it inherits above its own (both apply). The prompt builder's preview shows each rule block's source.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RULE_MODES, rulesPromptName, type Project, type Prompt, type RuleMode } from '@vibem/shared';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../../lib/api.js';
import { saveErrorText, useBaseVersion } from '../../lib/baseVersion.js';
import { ProvenanceBadge } from '../../ui/Provenance.js';
import { readTabDraft, useTabDraft, writeTabDraft } from '../../ui/drafts.js';
import { ago } from '../../ui/format.js';
import { Card, Note, QueryLoadError, CardHeader, ErrorLine, Pill } from '../../ui/kit.js';
import { Button, Dialog } from '../controls.js';

/** The rules sections of a layer: the common rules, then one per mode. */
export const RULE_SECTIONS: readonly { mode: RuleMode | null; title: string; hint: string }[] = [
  { mode: null, title: 'Every run', hint: 'Added to the prompt of every run, controller sessions excepted.' },
  ...RULE_MODES.map((mode) => ({
    mode,
    title: `${mode[0]!.toUpperCase()}${mode.slice(1)} runs`,
    hint:
      mode === 'dev'
        ? 'Added to dev runs, after the rules of every run. Research and design runs get them too.'
        : `Added to ${mode} runs, after the rules of every run.`,
  })),
];

/** The layer's own rules prompt of a section (a project list also holds inherited global prompts). */
export function ownRule(list: readonly Prompt[] | undefined, mode: RuleMode | null, scope: 'global' | 'project') {
  return list?.find((p) => p.name === rulesPromptName(mode) && p.scope === scope);
}

/** The listing filter of a layer's rules prompts (VM-1986): names holding `rules`, the exact names kept after. */
export const RULES_FILTER = { filter: { name: { contains: 'rules' } }, limit: 500 } as const;

/**
 * The rules prompts of a layer (VM-1986): listed by name (`rules`, `rules.<mode>`) — an unfiltered listing has pages,
 * and a layer with many prompts holds them past the first. `own` = the layer's own (a project's: scope project; its
 * listing also holds the global prompts it inherits), `global` = the global ones (the global layer: the same list).
 */
export async function layerRules(list: {
  global: () => Promise<Prompt[]>;
  project?: () => Promise<Prompt[]>;
}): Promise<{ global: Prompt[]; own: Prompt[] }> {
  const names = new Set<string>(RULE_SECTIONS.map((s) => rulesPromptName(s.mode)));
  const global = (await list.global()).filter((p) => names.has(p.name));
  if (!list.project) return { global, own: global };
  const own = (await list.project()).filter((p) => names.has(p.name) && p.scope === 'project');
  return { global, own };
}

export function RulesPanel({ project }: { project: Project | null }) {
  const scope = project ? 'project' : 'global';
  const rules = useQuery({
    queryKey: ['rules', 'layer', project?.id ?? 'global'],
    queryFn: () =>
      layerRules({
        global: async () => (await api.ops.listGlobalPrompts({ query: RULES_FILTER as never })).items as Prompt[],
        ...(project
          ? {
              project: async () =>
                (await api.ops.listProjectPrompts({ params: { id: project.id }, query: RULES_FILTER as never }))
                  .items as Prompt[],
            }
          : {}),
      }),
  });
  const preview = project ? `/projects/${project.slug}/settings?section=prompts` : '/settings/prompts';
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="rules-panel">
      <Card>
        <p className="px-4 py-3 text-[13px] text-tx2">
          {project
            ? 'What runs of this project are told, besides the built-in prompt: the global rules apply first, then ' +
              'these. Each save is a new version; older versions can be restored. '
            : 'What runs of every project are told, besides the built-in prompt; a project adds its own rules after ' +
              'these. Each save is a new version; older versions can be restored. '}
          <Link className="text-blue hover:underline" to={preview}>
            Prompt builder
          </Link>
          {' shows the whole prompt of a mode with each block’s source. The workspace file '}
          <code className="font-mono text-[12px]">.vibemachine/rules.md</code>
          {' is the repository’s own: runs get it as CLAUDE.md and AGENTS.md in the checkout, versioned with the code.'}
        </p>
      </Card>
      {rules.error ? (
        <QueryLoadError what="the rules" q={rules} />
      ) : !rules.data ? (
        <Note>Loading…</Note>
      ) : (
        RULE_SECTIONS.map((s) => (
          <RuleCard
            key={s.title}
            project={project}
            section={s}
            own={ownRule(rules.data.own, s.mode, scope)}
            inherited={project ? ownRule(rules.data.global, s.mode, 'global') : undefined}
          />
        ))
      )}
    </div>
  );
}

/**
 * The editor text after the saved rule changed from `prev` to `saved` (VM-1987): a draft that still showed `prev`
 * (nothing typed, or a revert) follows the new version; one with edits of its own — typed while a save was in flight,
 * or open while another tab saved — is kept as an unsaved draft, never overwritten.
 */
export function nextDraft(draft: string, prev: string, saved: string): string {
  return draft.trim() === prev.trim() ? saved : draft;
}

/** The draft scope of a rule's unsaved text (VM-2588): it outlives the section, like the other settings edits. */
export const ruleDraftScope = (projectId: string | null, mode: RuleMode | null) =>
  `rules:${projectId ? `project:${projectId}` : 'global'}:${rulesPromptName(mode)}`;

function RuleCard({
  project,
  section,
  own,
  inherited,
}: {
  project: Project | null;
  section: (typeof RULE_SECTIONS)[number];
  own: Prompt | undefined;
  inherited: Prompt | undefined;
}) {
  const qc = useQueryClient();
  const name = rulesPromptName(section.mode);
  const saved = own?.body ?? '';
  const draftScope = ruleDraftScope(project?.id ?? null, section.mode);
  const [draft, setDraft] = useState(() => readTabDraft(draftScope) ?? saved);
  const prevSaved = useRef(saved);
  useEffect(() => {
    const prev = prevSaved.current;
    prevSaved.current = saved;
    setDraft((d) => nextDraft(d, prev, saved));
  }, [saved]);
  const dirty = draft.trim() !== saved.trim();
  const basedOn = useBaseVersion(own?.version, dirty);
  useTabDraft(draftScope, dirty ? draft : null);
  const [showHistory, setShowHistory] = useState(false);
  const [reverting, setReverting] = useState<number | null>(null);
  // Awaited by the mutations: Save stays pending until the new version is loaded, so a second save never sends
  // the old version as ifVersion (VM-1987).
  const invalidate = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: ['prompts'] }),
      qc.invalidateQueries({ queryKey: ['harness'] }),
      qc.invalidateQueries({ queryKey: ['rules'] }),
    ]);
  const history = useQuery({
    queryKey: ['rules', 'history', project?.id ?? 'global', name, own?.version ?? 0],
    enabled: showHistory && Boolean(own),
    queryFn: () =>
      (project
        ? api.ops.getProjectPrompt({ params: { id: project.id, name }, query: { history: true } as never })
        : api.ops.getGlobalPrompt({ params: { name }, query: { history: true } as never })) as Promise<Prompt>,
  });
  const save = useMutation({
    mutationFn: (text: string) => {
      const body = { body: text.trim() };
      const opts = own ? { ifVersion: basedOn.version ?? own.version } : undefined;
      return project
        ? api.ops.putPrompt({ params: { id: project.id, name }, body }, opts)
        : api.ops.putGlobalPrompt({ params: { name }, body }, opts);
    },
    // The owner may have left the section meanwhile: what is saved is no draft any more.
    onSuccess: (next, text) => {
      basedOn.saved((next as Prompt).version);
      if (readTabDraft(draftScope) === text) writeTabDraft(draftScope, null);
    },
    onError: basedOn.failed,
    onSettled: invalidate,
  });
  const revert = useMutation({
    mutationFn: (version: number) => {
      const opts = { ifVersion: own!.version };
      return project
        ? api.ops.revertPrompt({ params: { id: project.id, name }, body: { version } }, opts)
        : api.ops.revertGlobalPrompt({ params: { name }, body: { version } }, opts);
    },
    onSuccess: () => setReverting(null),
    onSettled: invalidate,
  });
  const layer = project ? 'project' : 'global';
  return (
    <Card>
      <section aria-label={`Rules: ${section.title}`} data-rule={name} className="min-w-0">
        <CardHeader
          title={section.title}
          right={
            own ? (
              <span className="font-mono" title={`Prompt ${name}, updated ${ago(own.updated_at)}`}>
                {`v${own.version}`}
              </span>
            ) : undefined
          }
        />
        <div className="flex min-w-0 flex-col gap-2 px-4 py-3">
          <p className="text-[12px] text-tx3">{section.hint}</p>
          {inherited?.body.trim() ? (
            <div className="flex min-w-0 flex-col gap-1" data-testid="inherited-rule">
              <span className="flex flex-wrap items-center gap-1.5 text-[12px] text-tx3">
                <ProvenanceBadge source="global" />
                <span>{`every project, v${inherited.version}`}</span>
                <Link className="text-blue hover:underline" to="/settings/rules">
                  Edit
                </Link>
              </span>
              <p className="rounded-md border border-dashed border-bd px-2.5 py-2 text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] text-tx2">
                {inherited.body}
              </p>
            </div>
          ) : null}
          <label className="flex min-w-0 flex-col gap-1">
            <span className="flex items-center gap-1.5 text-[12px] text-tx3">
              <ProvenanceBadge source={layer} /> {project ? 'This project' : 'Every project'}
            </span>
            <textarea
              data-edit-tracked
              aria-label={`Rules: ${section.title}`}
              value={draft}
              rows={Math.max(3, Math.min(20, draft.split('\n').length + 1))}
              onChange={(e) => {
                save.reset();
                setDraft(e.target.value);
              }}
              placeholder="Plain words the agent should follow (one block in the prompt)."
              className="w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-2 text-[13px] text-tx placeholder:text-tx3 max-md:text-[16px]"
            />
          </label>
          {save.error ? <ErrorLine className="text-[12px]">{saveErrorText(save.error)}</ErrorLine> : null}
          <div className="flex flex-wrap items-center gap-2">
            {own ? (
              <Button onClick={() => setShowHistory((v) => !v)} label={`Versions of ${section.title}`}>
                {showHistory ? 'Hide versions' : 'Versions'}
              </Button>
            ) : null}
            <span className="flex-1" />
            {dirty ? <span className="text-[12px] text-tx3">Unsaved</span> : null}
            <Button onClick={() => setDraft(saved)} disabled={!dirty || save.isPending}>
              Discard
            </Button>
            <Button
              kind="primary"
              onClick={() => save.mutate(draft)}
              disabled={!dirty || save.isPending}
              label={`Save ${section.title}`}
            >
              {save.isPending ? 'Saving…' : own ? 'Save new version' : 'Save'}
            </Button>
          </div>
          {showHistory ? (
            history.error ? (
              <ErrorLine className="text-[12px]">{errorMessage(history.error)}</ErrorLine>
            ) : !history.data ? (
              <p className="text-[12px] text-tx3">Loading…</p>
            ) : (
              <ol
                className="flex min-w-0 flex-col divide-y divide-bd rounded-md border border-bd"
                aria-label="Versions"
              >
                {(history.data.versions ?? []).map((v) => (
                  <li key={v.version} className="flex min-w-0 flex-col gap-1 px-2.5 py-2 text-[12px]">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-mono font-semibold">{`v${v.version}`}</span>
                      {v.version === own?.version ? <Pill tone="ac">current</Pill> : null}
                      {!v.body.trim() ? <Pill>empty</Pill> : null}
                      <span className="min-w-0 truncate text-tx3">{`${v.author} · ${ago(v.created_at)}`}</span>
                      <span className="flex-1" />
                      {v.version !== own?.version ? (
                        <Button
                          onClick={() => {
                            revert.reset();
                            setReverting(v.version);
                          }}
                          label={`Revert ${section.title} to v${v.version}`}
                        >
                          Revert
                        </Button>
                      ) : null}
                    </div>
                    {v.diff ? (
                      <pre className="max-h-48 overflow-auto rounded bg-s1 px-2 py-1 font-mono text-[11px] leading-[16px] whitespace-pre-wrap [overflow-wrap:anywhere] text-tx2">
                        {v.diff}
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ol>
            )
          ) : null}
        </div>
      </section>
      {reverting !== null && own ? (
        <Dialog
          title={`Revert ${section.title.toLowerCase()} rules to v${reverting}?`}
          onClose={() => setReverting(null)}
          actions={
            <>
              <Button onClick={() => setReverting(null)}>Cancel</Button>
              <Button kind="primary" disabled={revert.isPending} onClick={() => revert.mutate(reverting)}>
                {revert.isPending ? 'Reverting…' : 'Revert'}
              </Button>
            </>
          }
        >
          {`A new version v${own.version + 1} gets the text of v${reverting}; runs started from now on get it. v${own.version} stays in the history.`}
          {revert.error ? <ErrorLine className="mt-2">{errorMessage(revert.error)}</ErrorLine> : null}
        </Dialog>
      ) : null}
    </Card>
  );
}
