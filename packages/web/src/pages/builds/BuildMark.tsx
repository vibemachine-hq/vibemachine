/** Whether a build is the one to use (task VM-3140): the recommended one of its channel, or superseded by a newer one. */
import type { Build } from '@vibem/shared';
import { ENTITY_HIT, EntityLink } from '../../ui/EntityLink.js';
import { fullTime, shortDay } from '../../ui/format.js';
import { Pill } from '../../ui/kit.js';
import { buildName } from './buildModel.js';

export function BuildStatePill({ build: b }: { build: Pick<Build, 'recommended' | 'superseded_by'> }) {
  if (b.recommended) return <Pill tone="green">recommended</Pill>;
  if (!b.superseded_by) return null;
  return <Pill tone="yellow" wrap>{`superseded by ${buildName(b.superseded_by)}`}</Pill>;
}

/** Under a task's file that is a build: version, channel, commit and day, and its state, linked to the Builds page. */
export function BuildLine({ build: b, project }: { build: Build; project: string }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-tx3">
      <EntityLink
        to={{ kind: 'build', project, id: b.id }}
        className={`min-w-0 [overflow-wrap:anywhere] text-tx2 ${ENTITY_HIT}`}
      >
        {`Build ${buildName(b)}`}
      </EntityLink>
      <BuildStatePill build={b} />
      <span className="min-w-0 [overflow-wrap:anywhere]" title={fullTime(b.created_at)}>
        {[b.channel, b.commit?.slice(0, 7), shortDay(b.created_at)].filter(Boolean).join(' · ')}
      </span>
    </div>
  );
}
