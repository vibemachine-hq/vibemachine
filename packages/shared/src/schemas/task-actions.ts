// Zod-free (task 227): the CLI imports it through `@vibem/shared/light`.
/** Status actions: `POST /tasks/:id/<action>` (API.md). */
export const TASK_ACTIONS = [
  'start',
  'review',
  'verify',
  'done',
  'reject',
  'block',
  'reopen',
  'unready',
  'cancel',
  /** A run gives back a task it holds (`in_progress` → `ready`, note required; task VM-885). */
  'release',
] as const;
