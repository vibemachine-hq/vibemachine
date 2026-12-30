/**
 * The device dialog's form (task VM-2633): only the fields the owner edited are sent, and a change made elsewhere while
 * the dialog is open fills the others. A device's version also moves with the node's heartbeats, so it cannot guard the
 * save.
 */
import type { Device, DevicePatch } from '@vibem/shared';

export type DeviceFields = Pick<
  Device,
  | 'kind'
  | 'label'
  | 'expose'
  | 'exclusive'
  | 'protect'
  | 'all_projects'
  | 'allowed_projects'
  | 'share'
  | 'max_shared_runs'
>;

/** `max_shared_runs` is the text of its input; empty = not set. */
export type DeviceForm = Omit<DeviceFields, 'kind' | 'max_shared_runs'> & { max_shared_runs: string };

export const deviceForm = (d: DeviceFields): DeviceForm => ({
  label: d.label,
  expose: d.expose,
  exclusive: d.exclusive,
  protect: d.protect,
  all_projects: d.all_projects,
  allowed_projects: d.allowed_projects,
  share: d.share,
  max_shared_runs: d.max_shared_runs == null ? '' : String(d.max_shared_runs),
});

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id) => b.includes(id));

/**
 * The form after the device changed elsewhere: an untouched field takes the new value, an edited one stays. Projects
 * merge one by one, so picking one never gives back another that was withdrawn. `newer` = the new values of edited
 * fields that changed too, to show under them (switches have two values, so they cannot differ).
 */
export function rebaseDeviceForm(
  form: DeviceForm,
  before: DeviceFields,
  now: DeviceFields,
): { form: DeviceForm; newer: Partial<DeviceForm> } {
  const was = deviceForm(before);
  const is = deviceForm(now);
  const next: DeviceForm = { ...is };
  const newer: Partial<DeviceForm> = {};
  const keep = <K extends Exclude<keyof DeviceForm, 'allowed_projects'>>(k: K) => {
    if (form[k] === was[k]) return;
    next[k] = form[k];
    if (is[k] !== was[k] && is[k] !== form[k]) newer[k] = is[k];
  };
  keep('label');
  keep('expose');
  keep('exclusive');
  keep('protect');
  keep('all_projects');
  keep('share');
  keep('max_shared_runs');
  const added = form.allowed_projects.filter((id) => !was.allowed_projects.includes(id));
  const removed = was.allowed_projects.filter((id) => !form.allowed_projects.includes(id));
  next.allowed_projects = [
    ...is.allowed_projects.filter((id) => !removed.includes(id)),
    ...added.filter((id) => !is.allowed_projects.includes(id)),
  ];
  return { form: next, newer };
}

/** What the form changes on the device, as a patch; null when nothing. */
export function devicePatch(d: DeviceFields, form: DeviceForm): DevicePatch | null {
  const patch: DevicePatch = {};
  const label = form.label.trim();
  if (label !== d.label) patch.label = label;
  if (form.expose !== d.expose) patch.expose = form.expose;
  if (form.protect !== d.protect) patch.protect = form.protect;
  if (form.all_projects !== d.all_projects) patch.all_projects = form.all_projects;
  if (!sameList(form.allowed_projects, d.allowed_projects)) patch.allowed_projects = form.allowed_projects;
  if (d.kind === 'gpu') {
    // A GPU's `exclusive` mirrors its share on the master; send only the share for GPUs.
    if (form.share !== d.share) patch.share = form.share;
    const max = form.max_shared_runs.trim() === '' ? null : Number(form.max_shared_runs);
    if (form.share === 'shared' && max !== (d.max_shared_runs ?? null)) patch.max_shared_runs = max;
  } else if (form.exclusive !== d.exclusive) patch.exclusive = form.exclusive;
  return Object.keys(patch).length ? patch : null;
}

/** Who may use it (task 521): `all projects`, `no project yet`, `1 project`, `3 projects`. */
export function deviceProjectsText(d: Pick<Device, 'all_projects' | 'allowed_projects'>): string {
  if (d.all_projects) return 'all projects';
  const n = d.allowed_projects.length;
  return n === 0 ? 'no project yet' : `${n} project${n === 1 ? '' : 's'}`;
}
