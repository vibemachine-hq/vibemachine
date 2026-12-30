/**
 * Builds of a project (task VM-3140, SPEC §17.47): a card per package with its builds, newest first — which one to use,
 * version, commit, day, and where it runs. A row opens to the changes, the file or image, and the installations.
 * `?build=<id>` opens one.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Build, BuildTestState, Project } from '@vibem/shared';
import { ChevronRight, Download } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { formatSize } from '../../ui/attachmentsModel.js';
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { actorLabel, ago, fullTime, shortDay } from '../../ui/format.js';
import {
  Card,
  CardHeader,
  Chip,
  EmptyState,
  ErrorLine,
  Note,
  Pill,
  QueryLoadError,
  QueryRefreshError,
  type Tone,
} from '../../ui/kit.js';
import { useLiveSearchParams } from '../../ui/searchParams.js';
import { useErrorText, useNodeText } from '../../ui/simple.js';
import { Button, buttonLook } from '../controls.js';
import { contentUrl } from '../runs/contentUrl.js';
import { shortRun } from '../runs/model.js';
import { InstallDialog, RecommendDialog, TARGET_LABELS } from './BuildDialogs.js';
import { BuildStatePill } from './BuildMark.js';
import { buildName, factParts, groupPackages, shownBuilds, type BuildPackageGroup } from './buildModel.js';
import { useProjectBuilds } from './buildQueries.js';

const TESTS: Record<BuildTestState, { tone: Tone; text: string } | null> = {
  unknown: null,
  passed: { tone: 'gray', text: 'tests passed' },
  failed: { tone: 'red', text: 'tests failed' },
};

type BuildsProject = Pick<Project, 'id' | 'slug'>;
type Asked = { what: 'recommend' | 'install'; build: Build };

export function BuildsPage({ project }: { project: BuildsProject }) {
  const q = useProjectBuilds(project.id);
  const [params] = useLiveSearchParams();
  const linked = params.get('build');
  const [asked, setAsked] = useState<Asked | null>(null);
  const builds = q.data ?? [];
  if (q.error && !q.data) return <QueryLoadError what="the builds" q={q} />;
  if (!q.data) return <Note>Loading…</Note>;
  return (
    <div className="mx-auto flex w-full max-w-[1240px] min-w-0 flex-col gap-3">
      <QueryRefreshError what="the builds" q={q} />
      {linked && !builds.some((b) => b.id === linked) ? <Note>The linked build is no longer recorded.</Note> : null}
      {builds.length === 0 ? (
        <EmptyState title="No builds yet">
          When a run records an app file, a package or an image as a build, its versions appear here: which one to use,
          what changed, and where it is installed.
        </EmptyState>
      ) : (
        groupPackages(builds).map((g) => (
          <PackageCard key={g.name} group={g} project={project} linked={linked} onAsk={setAsked} />
        ))
      )}
      {asked?.what === 'recommend' ? (
        <RecommendDialog
          build={asked.build}
          siblings={builds.filter((b) => b.package === asked.build.package)}
          onClose={() => setAsked(null)}
        />
      ) : null}
      {asked?.what === 'install' ? (
        <InstallDialog build={asked.build} project={project} onClose={() => setAsked(null)} />
      ) : null}
    </div>
  );
}

function PackageCard({
  group: g,
  project,
  linked,
  onAsk,
}: {
  group: BuildPackageGroup;
  project: BuildsProject;
  linked: string | null;
  onAsk: (asked: Asked) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  // A channel whose last build moved or was removed is no filter any more.
  const channel = picked && g.channels.includes(picked) ? picked : null;
  const inChannel = channel ? g.builds.filter((b) => b.channel === channel) : g.builds;
  const shown = all ? inChannel : shownBuilds(inChannel, linked);
  return (
    <Card>
      <CardHeader title={<span className="[overflow-wrap:anywhere] whitespace-normal">{g.name}</span>} />
      {g.channels.length > 1 ? (
        <div role="group" aria-label={`Channels of ${g.name}`} className="flex flex-wrap gap-1.5 px-4 pt-2.5">
          {[null, ...g.channels].map((c) => (
            <Chip key={c ?? ''} active={channel === c} onClick={() => setPicked(c)}>
              {c ?? 'All channels'}
            </Chip>
          ))}
        </div>
      ) : null}
      <ul className="divide-y divide-bd" aria-label={`Builds of ${g.name}`}>
        {shown.map((b) => (
          <BuildRow key={b.id} build={b} project={project} linked={b.id === linked} onAsk={onAsk} />
        ))}
      </ul>
      {shown.length < inChannel.length ? (
        <div className="border-t border-bd px-4 py-2">
          <Button onClick={() => setAll(true)}>{`Show all ${inChannel.length}`}</Button>
        </div>
      ) : null}
    </Card>
  );
}

function BuildRow({
  build: b,
  project,
  linked,
  onAsk,
}: {
  build: Build;
  project: BuildsProject;
  linked: boolean;
  onAsk: (asked: Asked) => void;
}) {
  const [open, setOpen] = useState(linked);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!linked) return;
    setOpen(true);
    row.current?.scrollIntoView?.({ block: 'nearest' });
  }, [linked]);
  const tests = TESTS[b.tests];
  const on = b.installs.filter((i) => i.current).map((i) => i.target);
  return (
    <li ref={row} className={linked ? 'bg-s2' : undefined}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full min-w-0 items-start gap-2 px-4 py-2.5 text-left text-[13px] hover:bg-s2"
      >
        <ChevronRight
          size={14}
          aria-hidden="true"
          className={`mt-[3px] shrink-0 text-tx3 ${open ? 'rotate-90' : ''}`}
        />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-[600] [overflow-wrap:anywhere]">{buildName(b)}</span>
            {b.build_version ? <span className="font-mono text-[12px] text-tx3">{`#${b.number}`}</span> : null}
            <Pill>{b.channel}</Pill>
            <BuildStatePill build={b} />
            {tests ? <Pill tone={tests.tone}>{tests.text}</Pill> : null}
          </span>
          <span className="text-[12px] text-tx2" title={fullTime(b.created_at)}>
            {shortDay(b.created_at)}
            {b.commit ? (
              <>
                {' · commit '}
                <span className="font-mono">{b.commit.slice(0, 7)}</span>
              </>
            ) : null}
            {b.file ? ` · ${formatSize(b.file.size)}` : null}
          </span>
          <span className="font-mono text-[12px] [overflow-wrap:anywhere] text-tx3">
            {b.file?.name ?? b.image?.ref}
          </span>
          {on.length ? (
            <span className="text-[12px] [overflow-wrap:anywhere] text-tx2">{`Installed on ${on.join(', ')}`}</span>
          ) : null}
        </span>
      </button>
      {open ? <BuildDetails build={b} project={project} onAsk={onAsk} /> : null}
    </li>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 gap-x-3 max-md:flex-col md:items-baseline">
      <dt className="w-28 shrink-0 text-[12px] text-tx3">{label}</dt>
      <dd className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function BuildDetails({
  build: b,
  project,
  onAsk,
}: {
  build: Build;
  project: BuildsProject;
  onAsk: (asked: Asked) => void;
}) {
  const qc = useQueryClient();
  const errorText = useErrorText();
  const nodeText = useNodeText();
  const unmark = useMutation({
    mutationFn: () =>
      api.ops.updateBuild({ params: { id: b.id }, body: { recommended: false } }, { ifVersion: b.version }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['builds'] }),
  });
  const name = buildName(b);
  const facts = b.facts ? factParts(b.facts) : [];
  return (
    <div className="flex min-w-0 flex-col gap-3 pr-4 pb-3.5 pl-[38px] text-[13px] max-md:pl-4">
      <dl className="flex min-w-0 flex-col gap-1.5 max-md:gap-2.5">
        {b.notes ? (
          <Fact label="Notes">
            <span className="whitespace-pre-line">{b.notes}</span>
          </Fact>
        ) : null}
        <Fact label="Changes">
          {b.tasks.length ? (
            <ul className="flex min-w-0 flex-col gap-1 max-md:gap-3">
              {b.tasks.map((t) => (
                <li key={t.id}>
                  <EntityLink
                    to={{ kind: 'task', project: project.slug, key: t.key }}
                    className={`font-mono text-[12px] ${ENTITY_HIT}`}
                  >
                    {t.key}
                  </EntityLink>{' '}
                  {t.title}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-tx3">No tasks recorded</span>
          )}
        </Fact>
        {b.commit ? (
          <Fact label="Commit">
            <span className="font-mono text-[12px]">{b.commit}</span>
            {b.repo ? ` in ${b.repo}` : null}
          </Fact>
        ) : null}
        {b.file ? (
          <Fact label="SHA-256">
            <span className="font-mono text-[12px]">{b.file.sha256}</span>
          </Fact>
        ) : null}
        {b.image ? (
          <Fact label="Image">
            <span className="font-mono text-[12px]">
              {b.image.digest ? `${b.image.ref.split('@')[0]}@${b.image.digest}` : b.image.ref}
            </span>
          </Fact>
        ) : null}
        {facts.length ? <Fact label="File says">{facts.join(' · ')}</Fact> : null}
        {b.facts?.signers?.length ? (
          <Fact label="Signed by">
            {b.facts.signers.map((s) => (
              <div key={s} className="font-mono text-[12px]">
                {s}
              </div>
            ))}
          </Fact>
        ) : null}
        <Fact label="Recorded">
          {`${fullTime(b.created_at)} by `}
          {b.run_id ? (
            <EntityLink to={{ kind: 'run', project: project.slug, id: b.run_id }} className={ENTITY_HIT}>
              {shortRun(b.run_id)}
            </EntityLink>
          ) : (
            actorLabel(b.created_by)
          )}
        </Fact>
        <Fact label="Installed on">
          {b.installs.length ? (
            <ul className="flex min-w-0 flex-col gap-1">
              {b.installs.map((i) => (
                <li key={i.id} className={i.current ? undefined : 'text-tx3'}>
                  {i.target}
                  <span className="text-[12px] text-tx3" title={fullTime(i.at)}>
                    {` · ${nodeText(TARGET_LABELS[i.kind]).toLowerCase()} · ${ago(i.at)}${i.current ? '' : ' · replaced by another build'}`}
                  </span>
                  {i.note ? <div className="text-[12px] text-tx3">{i.note}</div> : null}
                </li>
              ))}
            </ul>
          ) : (
            <span className="text-tx3">Nothing recorded</span>
          )}
        </Fact>
      </dl>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {b.artifact_id ? (
          <a href={contentUrl(b.artifact_id)} download={b.file?.name} className={buttonLook()}>
            <Download size={14} aria-hidden="true" />
            Download
          </a>
        ) : b.file ? (
          <span className="text-[12px] text-tx3">The file is gone</span>
        ) : null}
        {b.recommended ? (
          <Button disabled={unmark.isPending} onClick={() => unmark.mutate()} label={`Stop recommending ${name}`}>
            Stop recommending
          </Button>
        ) : (
          <Button onClick={() => onAsk({ what: 'recommend', build: b })} label={`Recommend ${name}`}>
            Recommend…
          </Button>
        )}
        <Button onClick={() => onAsk({ what: 'install', build: b })} label={`Record an installation of ${name}`}>
          Record installation…
        </Button>
      </div>
      {unmark.error ? <ErrorLine>{errorText(unmark.error)}</ErrorLine> : null}
    </div>
  );
}
