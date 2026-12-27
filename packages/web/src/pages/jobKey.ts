/** Query key of one job, apart from the Jobs page (VM-3085). */

export const jobKey = (id: string) => ['jobs', 'one', id] as const;
