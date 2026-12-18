import { EntityLink } from '../../ui/EntityLink.js';
import { Tag } from '../controls.js';
import { sourceLabel } from './model.js';

/** A task's source tag; a `project:<id>` source links to that project (VM-2158). */
export function SourceTag({
  source,
  projectName,
  tag = true,
}: {
  source: string;
  projectName: (id: string) => string | undefined;
  /** False: plain text (the lane card's meta line). */
  tag?: boolean;
}) {
  const label = sourceLabel(source, projectName);
  const slug = source.startsWith('project:') ? projectName(source.slice(8)) : undefined;
  return (
    <EntityLink to={slug ? { kind: 'project', slug } : null} quiet={tag}>
      {tag ? <Tag>{label}</Tag> : label}
    </EntityLink>
  );
}
