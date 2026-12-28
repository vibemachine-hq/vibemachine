/** The query of a project's milestones, apart from the pages that show them (VM-3085). */
import { loadMilestones } from './model.js';

export const milestonesKey = (projectId: string) => ['milestones', 'list', projectId] as const;

/** A project's milestones (the list rows and simple mode's column choice share the query). */
export const milestonesQuery = (projectId: string) => ({
  queryKey: milestonesKey(projectId),
  queryFn: () => loadMilestones(projectId),
  staleTime: 60_000,
});
