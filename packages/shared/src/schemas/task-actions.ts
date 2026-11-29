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
] as const;
