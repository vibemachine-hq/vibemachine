import type { DeployAction, Deployment, DeploymentStatus, DeploySource, Environment, HealthCheck } from '@vibem/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { deployments, environments } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

export interface EnvironmentInput {
  project_id: string;
  name: string;
  url?: string | null;
  gate?: 'none' | 'approval';
  deploy: DeployAction;
  health?: HealthCheck | null;
}

export type EnvironmentUpdate = Partial<Pick<EnvironmentInput, 'name' | 'url' | 'gate' | 'deploy' | 'health'>>;

export interface DeploymentInput {
  project_id: string;
  environment_id: string;
  environment: string;
  status: DeploymentStatus;
  triggered_by: string;
  /** What to deploy (VM-255); absent = the merge branch heads. */
  source?: DeploySource | null;
}

export type DeploymentUpdate = Partial<
  Pick<Deployment, 'status' | 'commits' | 'job_id' | 'inbox_item_id' | 'error' | 'started_at' | 'ended_at'>
>;

/** Deploy environments and their deployments (SPEC §17.12, task 160). */
export function environmentRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: EnvironmentInput): Environment {
      const at = now();
      return db
        .insert(environments)
        .values({
          id: newId(),
          project_id: input.project_id,
          name: input.name,
          url: input.url ?? null,
          gate: input.gate ?? 'none',
          deploy: input.deploy,
          health: input.health ?? null,
          created_at: at,
          updated_at: at,
        })
        .returning()
        .get();
    },

    get(id: string): Environment | undefined {
      return db.select().from(environments).where(eq(environments.id, id)).get();
    },

    getByName(projectId: string, name: string): Environment | undefined {
      return db
        .select()
        .from(environments)
        .where(and(eq(environments.project_id, projectId), eq(environments.name, name)))
        .get();
    },

    list(projectId: string): Environment[] {
      return db
        .select()
        .from(environments)
        .where(eq(environments.project_id, projectId))
        .orderBy(environments.created_at, environments.id)
        .all();
    },

    update(id: string, patch: EnvironmentUpdate): Environment | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(environments)
        .set({ ...values, updated_at: now(), ...bump() })
        .where(eq(environments.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(environments).where(eq(environments.id, id)).run().changes > 0;
    },

    createDeployment(input: DeploymentInput): Deployment {
      return db
        .insert(deployments)
        .values({
          id: newId(),
          ...input,
          source: input.source ?? null,
          commits: {},
          job_id: null,
          inbox_item_id: null,
          error: null,
          created_at: now(),
          started_at: null,
          ended_at: null,
        })
        .returning()
        .get();
    },

    deployment(id: string): Deployment | undefined {
      return db.select().from(deployments).where(eq(deployments.id, id)).get();
    },

    /** The deployment an approval item belongs to. */
    deploymentByItem(itemId: string): Deployment | undefined {
      return db.select().from(deployments).where(eq(deployments.inbox_item_id, itemId)).get();
    },

    /** Newest first. */
    deployments(filter: { project_id?: string; environment_id?: string; status?: DeploymentStatus[] }): Deployment[] {
      return db
        .select()
        .from(deployments)
        .where(
          and(
            filter.project_id ? eq(deployments.project_id, filter.project_id) : undefined,
            filter.environment_id ? eq(deployments.environment_id, filter.environment_id) : undefined,
            filter.status?.length ? inArray(deployments.status, filter.status) : undefined,
          ),
        )
        .orderBy(desc(deployments.created_at), desc(deployments.id))
        .all();
    },

    updateDeployment(id: string, patch: DeploymentUpdate): Deployment | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.deployment(id);
      return db.update(deployments).set(values).where(eq(deployments.id, id)).returning().get();
    },
  };
}
