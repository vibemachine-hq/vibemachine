/**
 * Settings › Registry › Node images (task VM-279, design docs/design/proposals/VM-248 `node_images_card`, SPEC
 * §17.40): the `vibemachine` node image of every architecture for this version in the platform registry —
 * current (digest, built on, size), missing (Build on <node of that arch>), building (job link) or failed (job log),
 * unknown when the registry lookup failed. A table at desktop width, one card per architecture on phones.
 * `target="run"` (VM-314): the same for the master's run image `vibemachine-run:<tag>` that nodes of every
 * architecture pull at run start ("Run images", no build line: a node of that architecture builds it).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Node, NodeImageBootstrap, NodeImagesStatus } from '@vibem/shared';
import { Copy, Hammer, Terminal } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { ApiError, api, errorMessage } from '../../lib/api.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill, type Tone } from '../../ui/kit.js';
import { Button, Tag } from '../controls.js';
import { imageBuildBlocker } from '../NodeImageCard.js';
import { useNodeList } from '../NodesPage.js';

export const NODE_IMAGES_KEY = ['registry', 'node-images'] as const;

export type ImageTarget = 'node' | 'run';

type Arch = NodeImagesStatus['arches'][number];

const STATE: Record<Arch['state'], { tone: Tone; label: string }> = {
  current: { tone: 'green', label: 'current' },
  // Only the moving alias of another build is in the registry (VM-533): never current.
  older: { tone: 'yellow', label: 'older build' },
  missing: { tone: 'yellow', label: 'missing' },
  building: { tone: 'blue', label: 'building' },
  failed: { tone: 'red', label: 'failed' },
  unknown: { tone: 'tx3', label: 'unknown' },
};

/** `sha256:3f9a…d07e`. */
export function shortDigest(d: string | null): string {
  if (!d) return '–';
  const [algo, hex = ''] = d.split(':');
  return hex.length > 12 ? `${algo}:${hex.slice(0, 4)}…${hex.slice(-4)}` : d;
}

export function sizeText(b: number | null): string {
  if (b === null) return '–';
  return b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
}

/**
 * Who builds a missing or failed architecture: the first node of that arch that can (no blocker), else why none can.
 */
export function buildCandidate(a: Arch, nodes: readonly Node[]): { node: Node | null; reason: string | null } {
  const ofArch = a.nodes.map((r) => nodes.find((n) => n.id === r.id)).filter((n): n is Node => !!n);
  if (ofArch.length === 0) return { node: null, reason: `No ${a.arch} node has joined.` };
  const ready = ofArch.find((n) => imageBuildBlocker(n) === null);
  if (ready) return { node: ready, reason: null };
  return { node: null, reason: `${ofArch[0]!.name}: ${imageBuildBlocker(ofArch[0]!)}` };
}

function useNodeImages(target: ImageTarget) {
  return useQuery({
    queryKey: [...NODE_IMAGES_KEY, target],
    queryFn: () => api.ops.getNodeImages(target === 'run' ? { query: { target } } : {}) as Promise<NodeImagesStatus>,
    // A master without a run image answers `configured: false, reason: no_run_image` (VM-616; 409 before).
    retry: (n, err) => !(err instanceof ApiError && err.status === 409) && n < 2,
    refetchInterval: (q) => (q.state.data?.arches.some((a) => a.state === 'building') ? 5000 : false),
  });
}

/**
 * The owner's build line for an architecture no joined node can build (task VM-292, built-in registry only): a
 * command to run as root on a Docker machine of that architecture, valid 2 h, with a copy button.
 */
export function BuildLine({ arch }: { arch: string }) {
  const create = useMutation({
    mutationFn: () => api.ops.createNodeImageBootstrap({ body: {} }) as Promise<NodeImageBootstrap>,
  });
  const [copied, setCopied] = useState(false);
  const line = create.data;
  if (!line) {
    return (
      <div className="flex flex-col items-start gap-1 md:items-end">
        <Button disabled={create.isPending} onClick={() => create.mutate()}>
          <Terminal size={14} aria-hidden="true" />
          <span className="min-w-0 truncate">{create.isPending ? 'Creating…' : 'Build on a machine…'}</span>
        </Button>
        {create.error ? <span className="break-words text-[12px] text-red">{errorMessage(create.error)}</span> : null}
      </div>
    );
  }
  return (
    <div className="flex w-full min-w-0 flex-col gap-1 text-left" data-testid={`build-line-${arch}`}>
      <span className="text-[12px] text-tx2">{`Run as root on an ${arch} machine with Docker (valid until ${fullTime(line.expires_at)}):`}</span>
      <code className="block max-h-24 overflow-auto rounded border border-bd bg-s2 px-2 py-1 font-mono text-[11px] break-all text-tx">
        {line.command}
      </code>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          onClick={() =>
            void navigator.clipboard?.writeText(line.command).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          <Copy size={14} aria-hidden="true" />
          {copied ? 'Copied' : 'Copy'}
        </Button>
        <span className="text-[11px] text-tx3">
          It builds the image there and pushes it here; then that machine can join.
        </span>
      </div>
    </div>
  );
}

/** The action or explanation of one architecture: Build on <node>, the job link, the error. */
function ArchAction({
  arch: a,
  nodes,
  builtin,
  target,
}: {
  arch: Arch;
  nodes: readonly Node[];
  builtin: boolean;
  target: ImageTarget;
}) {
  const qc = useQueryClient();
  const start = useMutation({
    mutationFn: (nodeId: string) =>
      api.ops.buildNodeImage({
        params: { id: nodeId },
        body: { manifest: true, ...(target === 'run' ? { target } : {}) },
      }),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: NODE_IMAGES_KEY });
      void qc.invalidateQueries({ queryKey: ['jobs'] });
    },
  });
  const job = a.job;
  if (a.state === 'building' && job) {
    return (
      <span className="text-[12px] text-tx2">
        {job.node_name ? `on ${job.node_name} · ` : ''}
        <Link to={`/activity/jobs?job=${job.id}`} className="whitespace-nowrap text-blue hover:underline">
          Open job
        </Link>
      </span>
    );
  }
  if (a.state === 'current') {
    return a.built_at ? (
      <span className="text-[12px] text-tx3" title={fullTime(a.built_at)}>
        {ago(a.built_at)}
      </span>
    ) : null;
  }
  if (a.state === 'unknown') return <span className="break-words text-[12px] text-red">{a.error}</span>;
  const { node, reason } = buildCandidate(a, nodes);
  return (
    <div className="flex flex-col items-start gap-1 md:items-end">
      {a.state === 'failed' && job ? (
        <span className="break-words text-[12px] text-red md:text-right">
          {job.error ? `${job.error} · ` : ''}
          <Link to={`/activity/jobs?job=${job.id}`} className="whitespace-nowrap text-blue hover:underline">
            Job log
          </Link>
        </span>
      ) : null}
      {node ? (
        <Button disabled={start.isPending} onClick={() => start.mutate(node.id)}>
          <Hammer size={14} aria-hidden="true" />
          <span className="min-w-0 truncate">Build on {node.name}</span>
        </Button>
      ) : (
        <span className="break-words text-[12px] text-tx3 md:text-right">{reason}</span>
      )}
      {!node && builtin && target === 'node' ? <BuildLine arch={a.arch} /> : null}
      {start.error ? <span className="break-words text-[12px] text-red">{errorMessage(start.error)}</span> : null}
      {start.data ? (
        <Link to={`/activity/jobs?job=${start.data.job_id}`} className="text-[12px] text-blue hover:underline">
          Build queued — open job
        </Link>
      ) : null}
    </div>
  );
}

/** `older build (b21eccb8)` names the build the alias points at (VM-533). */
function StatePill({ state, commit }: { state: Arch['state']; commit?: string | null }) {
  const label = state === 'older' ? `older build (${commit ?? 'unknown'})` : STATE[state].label;
  return <Pill tone={STATE[state].tone}>{label}</Pill>;
}

export function NodeImagesCard({ target = 'node' }: { target?: ImageTarget }) {
  const q = useNodeImages(target);
  const nodes = useNodeList().data ?? [];
  const d = q.data;
  const run = target === 'run';
  const repo = run ? 'vibemachine-run' : 'vibemachine';
  // A 409 from an older master (before VM-616) means the same.
  const noRunImage = d?.reason === 'no_run_image' || (q.error instanceof ApiError && q.error.status === 409);
  return (
    <Card>
      <CardHeader
        title={run ? 'Run images' : 'Node images'}
        right={d && !noRunImage ? <span className="truncate font-mono">{`${repo}:${d.version}`}</span> : null}
      />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        <span className="block max-w-[72ch]">
          {run ? (
            <>
              The master&apos;s <span className="font-mono">vibemachine-run</span> image per architecture (one
              multi-arch tag). Nodes pull it when a run starts, so every architecture of a joined node needs one; each
              is built natively by a node of that architecture.
            </>
          ) : (
            <>
              The <span className="font-mono">vibemachine</span> image per architecture (one multi-arch tag). Joining
              and provisioned machines pull theirs from here; each is built natively by a node of that architecture.
            </>
          )}
        </span>
      </p>
      {noRunImage ? (
        <p
          className={CARD_NOTE}
        >{`${capital(d?.message ?? errorMessage(q.error))}. Nodes then run their own run image.`}</p>
      ) : q.error ? (
        <Note tone="red">{errorMessage(q.error)}</Note>
      ) : !d ? (
        <Note>Loading…</Note>
      ) : !d.configured ? (
        // The reason is spelled out once, at the registry settings above (VM-732); here only what it means.
        <p className={CARD_NOTE} title={d.message ?? undefined}>
          {`Needs a usable registry (see Container registry above). ${
            run
              ? 'Run images are stored once there is one; until then each node runs its own.'
              : 'Node images are stored once there is one; until then machines that join build their image themselves.'
          }`}
        </p>
      ) : (
        <>
          <table className="w-full table-fixed text-[13px] max-md:hidden">
            <colgroup>
              <col className="w-[120px]" />
              <col className="w-[170px]" />
              <col />
              <col className="w-[120px]" />
              <col className="w-[80px]" />
              <col className="w-[220px]" />
            </colgroup>
            <thead>
              <tr className="border-b border-bd text-left text-[12px] text-tx3">
                <th className="px-4 py-2 font-[550]">Arch</th>
                <th className="px-2 py-2 font-[550]">State</th>
                <th className="px-2 py-2 font-[550]">Digest</th>
                <th className="px-2 py-2 font-[550]">Built on</th>
                <th className="px-2 py-2 text-right font-[550]">Size</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-bd">
              {d.arches.map((a) => (
                <tr key={a.arch}>
                  <td className="px-4 py-2.5">
                    <Tag>{a.arch}</Tag>
                  </td>
                  <td className="px-2 py-2.5">
                    <StatePill state={a.state} commit={a.commit ?? null} />
                  </td>
                  <td className="truncate px-2 py-2.5 font-mono text-[12px] text-tx2" title={a.digest ?? undefined}>
                    {a.state === 'missing' || a.state === 'failed' ? (
                      <span className="font-sans text-tx3">not in the registry</span>
                    ) : (
                      shortDigest(a.digest)
                    )}
                  </td>
                  <td className="truncate px-2 py-2.5 font-mono text-[12px] text-tx2">{a.built_on ?? '–'}</td>
                  <td className="px-2 py-2.5 text-right font-mono text-[12px] text-tx2">{sizeText(a.size_bytes)}</td>
                  <td className="px-4 py-2.5 text-right">
                    <ArchAction arch={a} nodes={nodes} builtin={d.kind === 'builtin'} target={target} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="divide-y divide-bd md:hidden" aria-label={run ? 'Run images' : 'Node images'}>
            {d.arches.map((a) => (
              <li key={a.arch} className="flex flex-col gap-1.5 px-4 py-3 text-[13px]">
                <div className="flex items-center gap-2">
                  <Tag>{a.arch}</Tag>
                  <StatePill state={a.state} commit={a.commit ?? null} />
                </div>
                {a.state === 'current' || a.state === 'older' ? (
                  <div className="flex flex-wrap gap-x-3 font-mono text-[12px] text-tx2">
                    <span>{shortDigest(a.digest)}</span>
                    {a.built_on ? <span>{a.built_on}</span> : null}
                    <span>{sizeText(a.size_bytes)}</span>
                  </div>
                ) : null}
                <ArchAction arch={a} nodes={nodes} builtin={d.kind === 'builtin'} target={target} />
              </li>
            ))}
          </ul>
          <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
            Multi-arch tag <span className="break-all font-mono">{d.manifest.image}</span>:{' '}
            <StatePill state={d.manifest.state} />
            {d.manifest.state === 'missing'
              ? ' — pushed by the build of the last missing architecture.'
              : d.manifest.state === 'older'
                ? ` — only the moving alias of another build; the master runs ${d.build ?? d.version}.`
                : d.manifest.error
                  ? ` — ${d.manifest.error}`
                  : ''}
          </p>
        </>
      )}
    </Card>
  );
}

const capital = (s: string) => (s ? s[0]!.toUpperCase() + s.slice(1) : s).replace(/\.$/, '');

/** A note in the card's own 12 px body size (VM-732: 13 px notes under 12 px descriptions). */
/** A card's note under its header; prose keeps its 72ch measure (VM-1263; the padding counts in). */
export const CARD_NOTE = 'max-w-[calc(72ch+2rem)] px-4 py-3 text-[12px] text-tx2';
