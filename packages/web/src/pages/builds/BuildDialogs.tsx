/** Dialogs of the Builds page (task VM-3140): recommend a build in a channel, record where one was installed. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BUILD_TARGET_KINDS, type Build, type BuildTargetKind, type Project } from '@vibem/shared';
import { useId, useState, type ReactNode } from 'react';
import { api } from '../../lib/api.js';
import { INPUT } from '../../ui/fields.js';
import { ErrorLine } from '../../ui/kit.js';
import { useNodesQuery } from '../../ui/nodeDown.js';
import { useErrorText, useNodeText } from '../../ui/simple.js';
import { Button, Dialog } from '../controls.js';
import { buildName, replacedBy } from './buildModel.js';

export const TARGET_LABELS: Record<BuildTargetKind, string> = {
  device: 'Test device',
  node: 'Node',
  server: 'Server',
  deploy_target: 'Deploy target',
  other: 'Other',
};

function Labelled({ label, id, hint, children }: { label: string; id: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label className="text-[12px] text-tx2" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint ? <span className="text-[12px] [overflow-wrap:anywhere] text-tx3">{hint}</span> : null}
    </div>
  );
}

export function RecommendDialog({
  build: b,
  siblings,
  onClose,
}: {
  build: Build;
  siblings: readonly Build[];
  onClose: () => void;
}) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const [channel, setChannel] = useState(b.channel);
  const name = channel.trim();
  const loses = replacedBy(b, name, siblings);
  const save = useMutation({
    mutationFn: () =>
      api.ops.updateBuild(
        { params: { id: b.id }, body: { recommended: true, ...(name === b.channel ? {} : { channel: name }) } },
        { ifVersion: b.version },
      ),
    onSuccess: onClose,
    // Also after a refusal: another change may have come first.
    onSettled: () => void qc.invalidateQueries({ queryKey: ['builds'] }),
  });
  return (
    <Dialog
      title={`Recommend ${buildName(b)}`}
      onClose={onClose}
      error={save.error ? <ErrorLine>{errorText(save.error)}</ErrorLine> : null}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!name || save.isPending} onClick={() => save.mutate()}>
            Recommend
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        {b.tests === 'failed' ? <p className="text-red">The tests of this build failed.</p> : null}
        <Labelled
          label="Channel"
          id={`${id}-channel`}
          hint={
            loses
              ? `${buildName(loses)} is recommended there now and loses the mark.`
              : 'One build per channel is the one to use. No other build has the mark there.'
          }
        >
          <input
            id={`${id}-channel`}
            className={INPUT}
            list={`${id}-channels`}
            maxLength={40}
            autoCapitalize="none"
            value={channel}
            onChange={(e) => setChannel(e.target.value)}
          />
          <datalist id={`${id}-channels`}>
            {[...new Set(['stable', 'test', ...siblings.map((s) => s.channel)])].map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Labelled>
      </div>
    </Dialog>
  );
}

export function InstallDialog({
  build: b,
  project,
  onClose,
}: {
  build: Build;
  project: Pick<Project, 'id'>;
  onClose: () => void;
}) {
  const id = useId();
  const qc = useQueryClient();
  const errorText = useErrorText();
  const nodeText = useNodeText();
  const [kind, setKind] = useState<BuildTargetKind>('device');
  const [target, setTarget] = useState('');
  const [note, setNote] = useState('');
  const devices = useQuery({
    queryKey: ['test-devices'],
    queryFn: async () => (await api.ops.getTestDevices({})).items,
  });
  const nodes = useNodesQuery();
  // Devices and nodes are picked: the master knows them by name. The rest is free text.
  const list = kind === 'device' ? devices : kind === 'node' ? nodes : null;
  const names =
    kind === 'device'
      ? (devices.data ?? []).filter((d) => d.all_projects || d.allowed_projects.includes(project.id)).map((d) => d.name)
      : (nodes.data ?? []).map((n) => n.name);
  const save = useMutation({
    mutationFn: () =>
      api.ops.addBuildInstall({
        params: { id: b.id },
        body: { kind, target: target.trim(), ...(note.trim() ? { note: note.trim() } : {}) },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['builds'] });
      onClose();
    },
  });
  const kindName = nodeText(TARGET_LABELS[kind]);
  return (
    <Dialog
      size="form"
      title={`Record an installation of ${buildName(b)}`}
      onClose={onClose}
      error={save.error ? <ErrorLine>{errorText(save.error)}</ErrorLine> : null}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button kind="primary" disabled={!target.trim() || save.isPending} onClick={() => save.mutate()}>
            Record
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-[13px]">
        <p className="text-tx2">This only notes where the build is. Nothing is installed.</p>
        <Labelled label="Installed on" id={`${id}-kind`}>
          <select
            id={`${id}-kind`}
            className={INPUT}
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as BuildTargetKind);
              setTarget('');
            }}
          >
            {BUILD_TARGET_KINDS.map((k) => (
              <option key={k} value={k}>
                {nodeText(TARGET_LABELS[k])}
              </option>
            ))}
          </select>
        </Labelled>
        {list ? (
          <Labelled
            label={kindName}
            id={`${id}-target`}
            hint={
              list.error
                ? errorText(list.error)
                : list.data && !names.length
                  ? kind === 'device'
                    ? 'No test device this project may use. Choose Other to type a name.'
                    : 'None yet.'
                  : null
            }
          >
            <select
              id={`${id}-target`}
              className={INPUT}
              value={target}
              disabled={!names.length}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">{list.isPending ? 'Loading…' : 'Choose…'}</option>
              {names.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </Labelled>
        ) : (
          <Labelled label="Name" id={`${id}-target`}>
            <input
              id={`${id}-target`}
              className={INPUT}
              maxLength={100}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            />
          </Labelled>
        )}
        <Labelled label="Note (optional)" id={`${id}-note`}>
          <input
            id={`${id}-note`}
            className={INPUT}
            maxLength={1000}
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </Labelled>
      </div>
    </Dialog>
  );
}
