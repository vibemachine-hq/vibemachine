/**
 * Node page "Node image" card (task VM-278, part 2 of VM-269; SPEC §17.40): "Build node image on <node>" starts the
 * `node.image_build` job (`POST /nodes/:id/image-build`), which builds `images/vibemachine` natively on this node and
 * pushes `<registry>/<ns>/vibemachine:<version>-<arch>`, optionally the multi-arch manifest. The card shows the latest
 * build of this node with a link to the job. The action is disabled, with the reason in plain text (phones have no
 * tooltips), when the node is offline, speaks a protocol before 30 or has no Docker with BuildKit; everything else
 * (registry setting, build context) the master answers with a 409 that the dialog shows.
 * "Build run image on <node>" (VM-314) starts the same job with `target: 'run'`: the master's run image
 * `vibemachine-run:<tag>-<arch>`, which nodes of this architecture pull when a run starts.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IMAGE_BUILD_PROTOCOL, type Job, type Node } from '@vibem/shared';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, errorMessage } from '../lib/api.js';
import { ago } from '../ui/format.js';
import { Card, CardHeader, Note, StatusPill } from '../ui/kit.js';
import { Button, Dialog, Tag } from './controls.js';

export const NODE_IMAGE_BUILD_JOB = 'node.image_build';
export const nodeImageJobsKey = (nodeId: string) => ['jobs', 'node-image', nodeId] as const;

const HEARTBEAT_STALE_MS = 120_000;

/** `28.5.1` → [28, 5]; null when unparsable. */
function majorMinor(v: string | null | undefined): [number, number] | null {
  const m = /^(\d+)\.(\d+)/.exec(v ?? '');
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/**
 * Why this node cannot build the node image now, or null when it can (as far as the page knows): offline, an agent
 * before protocol 30 (or one that has not reported its protocol yet), no Docker, or a Docker without BuildKit (< 18.09).
 */
export function imageBuildBlocker(n: Pick<Node, 'status' | 'last_heartbeat'>, now: number = Date.now()): string | null {
  const hb = n.last_heartbeat;
  if (n.status === 'unreachable' || !hb?.at || now - Date.parse(hb.at) > HEARTBEAT_STALE_MS) {
    return 'The node is unreachable: it builds the image itself, so it has to be connected.';
  }
  const proto = hb.system?.vibem.protocol;
  if (proto === undefined) {
    return `The node has not reported its agent version yet; building needs protocol ${IMAGE_BUILD_PROTOCOL} or newer.`;
  }
  if (proto < IMAGE_BUILD_PROTOCOL) {
    return `The node agent speaks protocol ${proto}; building needs ${IMAGE_BUILD_PROTOCOL} or newer — update the node first.`;
  }
  const docker = hb.system?.docker;
  if (hb.docker_ok === false || docker === null || docker === undefined) {
    return 'Docker is not reachable on this node: the build needs Docker with BuildKit.';
  }
  const v = majorMinor(docker.version);
  if (v && (v[0] < 18 || (v[0] === 18 && v[1] < 9))) {
    return `Docker ${docker.version} has no BuildKit: the build needs Docker 18.09 or newer.`;
  }
  return null;
}

/** The latest image build of this node (any status). */
function useLatestBuild(nodeId: string) {
  return useQuery({
    queryKey: nodeImageJobsKey(nodeId),
    queryFn: async () =>
      ((
        await api.ops.listJobs({
          query: { filter: { kind: { eq: NODE_IMAGE_BUILD_JOB }, node_id: { eq: nodeId } }, limit: 1 } as never,
        })
      ).items[0] as Job | undefined) ?? null,
    // Follow a running build (job events refresh `['jobs', …]` as well).
    refetchInterval: (q) => (q.state.data && ['queued', 'running'].includes(q.state.data.status) ? 3000 : false),
  });
}

interface BuildResult {
  image?: string;
  pushed?: boolean;
  digest?: string | null;
  manifest?: { status: string; image: string | null; reason: string | null };
}

function LatestBuild({ job }: { job: Job }) {
  const r = (job.result ?? {}) as BuildResult;
  const running = job.status === 'queued' || job.status === 'running';
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-tx3">Last build</span>
        <StatusPill status={job.status} />
        <span className="text-tx3">{ago(job.ended_at ?? job.started_at ?? job.created_at)}</span>
        <Link to={`/activity/jobs?job=${job.id}`} className="ml-auto text-blue hover:underline">
          Open job
        </Link>
      </div>
      {running && job.progress.message ? (
        <p className="break-words text-tx2">
          {Math.round(job.progress.percent)}% · {job.progress.message}
        </p>
      ) : null}
      {job.status === 'failed' && job.error ? <p className="break-words text-red">{job.error}</p> : null}
      {r.image ? (
        <p className="break-all font-mono text-tx2">
          {r.pushed ? 'pushed ' : 'built '}
          {r.image}
        </p>
      ) : null}
      {r.manifest && r.manifest.status !== 'not_requested' ? (
        <p className="break-words text-tx2">
          manifest {r.manifest.status}
          {r.manifest.image ? <span className="break-all font-mono"> {r.manifest.image}</span> : null}
          {r.manifest.reason ? ` — ${r.manifest.reason}` : ''}
        </p>
      ) : null}
    </div>
  );
}

export function NodeImageCard({ node: n }: { node: Node }) {
  const qc = useQueryClient();
  const latest = useLatestBuild(n.id);
  const [open, setOpen] = useState<'node' | 'run' | null>(null);
  const [manifest, setManifest] = useState(true);
  const start = useMutation({
    mutationFn: (target: 'node' | 'run') =>
      api.ops.buildNodeImage({
        params: { id: n.id },
        body: { manifest, ...(target === 'run' ? { target } : {}) },
      }),
    onSuccess: () => {
      setOpen(null);
      void qc.invalidateQueries({ queryKey: ['jobs'] });
      void qc.invalidateQueries({ queryKey: ['registry', 'node-images'] });
    },
  });
  const blocker = imageBuildBlocker(n);
  const close = () => {
    setOpen(null);
    start.reset();
  };
  const run = open === 'run';
  const job = latest.data ?? null;
  const active = job !== null && (job.status === 'queued' || job.status === 'running');
  return (
    <Card>
      <CardHeader title="Node image" right={<Tag>{n.arch}</Tag>} />
      <p className="px-4 pt-3 text-[12px] text-tx2">
        Builds the <span className="font-mono">vibemachine</span> node image for{' '}
        <span className="font-mono">{n.arch}</span> natively on this node from the master&apos;s version and pushes it
        to the platform registry, so machines of this architecture can join. The run image (
        <span className="font-mono">vibemachine-run</span>) is built the same way for runs on this architecture.
      </p>
      {latest.error ? (
        <Note tone="red">{errorMessage(latest.error)}</Note>
      ) : job ? (
        <LatestBuild job={job} />
      ) : latest.data === null ? (
        <Note>No build on this node yet.</Note>
      ) : null}
      <div className="flex flex-col gap-1.5 border-t border-bd px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={blocker !== null || active} onClick={() => setOpen('node')}>
            <span className="min-w-0 truncate">Build node image on {n.name}</span>
          </Button>
          <Button disabled={blocker !== null || active} onClick={() => setOpen('run')}>
            <span className="min-w-0 truncate">Build run image on {n.name}</span>
          </Button>
          {start.data ? (
            <Link to={`/activity/jobs?job=${start.data.job_id}`} className="text-[12px] text-blue hover:underline">
              Build queued — open job
            </Link>
          ) : null}
        </div>
        {blocker ? (
          <p className="text-[12px] text-tx3">{blocker}</p>
        ) : active ? (
          <p className="text-[12px] text-tx3">A build is running on this node.</p>
        ) : null}
      </div>
      {open ? (
        <Dialog
          title={`Build ${run ? 'run' : 'node'} image on ${n.name}?`}
          onClose={close}
          actions={
            <>
              <Button onClick={close}>Cancel</Button>
              <Button kind="primary" disabled={start.isPending} onClick={() => start.mutate(open)}>
                Start build
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-2">
            <p>
              The node downloads the master&apos;s build context, builds the image with BuildKit and pushes{' '}
              <span className="break-words font-mono text-[12px]">
                {run ? 'vibemachine-run:<run tag>' : 'vibemachine:<version>'}-{n.arch}
              </span>{' '}
              to the registry in Settings → Registry.{' '}
              {run ? 'Nodes of this architecture then pull the master’s run image when a run starts. ' : ''}A cold build
              takes tens of minutes on a small board; progress goes to the job log.
            </p>
            <label className="flex items-start gap-2 max-md:min-h-11 max-md:items-center">
              <input
                type="checkbox"
                className="mt-0.5 max-md:mt-0"
                checked={manifest}
                onChange={(e) => setManifest(e.target.checked)}
              />
              <span>Then push the multi-arch manifest once every architecture is in the registry</span>
            </label>
            {start.error ? <p className="text-red">{errorMessage(start.error)}</p> : null}
          </div>
        </Dialog>
      ) : null}
    </Card>
  );
}
