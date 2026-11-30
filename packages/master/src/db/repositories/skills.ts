import { and, asc, eq, isNull } from 'drizzle-orm';
import { skills } from '../schema.js';
import { bump, defined, hasKeys, type RepoContext } from './context.js';

/** A stored custom skill (SPEC §13.2, task 145); the API view adds scope, hash and override flags. */
export type SkillRow = typeof skills.$inferSelect;

export interface SkillInput {
  project_id: string | null;
  name: string;
  description: string;
  content: string;
  files: Record<string, string>;
}

export type SkillUpdate = Partial<Pick<SkillInput, 'name' | 'description' | 'content' | 'files'>>;

/** Custom skills, versioned in the entity history (`skill`). */
export function skillRepository({ db, newId, now, history }: RepoContext) {
  const record = (s: SkillRow, op: 'create' | 'update' | 'delete', version = s.version) =>
    history?.({ entity: 'skill', entity_id: s.id, project_id: s.project_id, version, op, data: s });
  return {
    create(input: SkillInput): SkillRow {
      const at = now();
      const row = db
        .insert(skills)
        .values({ id: newId(), ...input, created_at: at, updated_at: at })
        .returning()
        .get();
      record(row, 'create');
      return row;
    },

    get(id: string): SkillRow | undefined {
      return db.select().from(skills).where(eq(skills.id, id)).get();
    },

    /** The skill of `name` in one scope (null project = global). */
    byName(projectId: string | null, name: string): SkillRow | undefined {
      return db
        .select()
        .from(skills)
        .where(and(projectId ? eq(skills.project_id, projectId) : isNull(skills.project_id), eq(skills.name, name)))
        .get();
    },

    /** Global skills (`project_id: null`), one project's own (`project_id`), or all; by name. */
    list(filter: { project_id?: string | null } = {}): SkillRow[] {
      const where =
        filter.project_id === undefined
          ? undefined
          : filter.project_id === null
            ? isNull(skills.project_id)
            : eq(skills.project_id, filter.project_id);
      return db.select().from(skills).where(where).orderBy(asc(skills.name), asc(skills.id)).all();
    },

    update(id: string, patch: SkillUpdate): SkillRow | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      const row = db
        .update(skills)
        .set({ ...values, updated_at: now(), ...bump() })
        .where(eq(skills.id, id))
        .returning()
        .get();
      if (row) record(row, 'update');
      return row;
    },

    delete(id: string): boolean {
      const row = this.get(id);
      if (row) record(row, 'delete', row.version + 1);
      return db.delete(skills).where(eq(skills.id, id)).run().changes > 0;
    },
  };
}

export type SkillRepository = ReturnType<typeof skillRepository>;
