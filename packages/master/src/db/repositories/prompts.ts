import type { Prompt, PromptVersion } from '@vibem/shared';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { prompts, promptVersions } from '../schema.js';
import type { RepoContext } from './context.js';

export interface PromptPutInput {
  /** null = global prompt. */
  project_id: string | null;
  name: string;
  body: string;
  author: string;
  /** Unified diff against the previous version; computed by the caller (empty for version 1). */
  diff?: string;
  /** Only applied when the prompt is created, or when given explicitly. */
  agent_editable?: boolean;
}

type PromptRow = typeof prompts.$inferSelect;

/** Versioned prompts (SPEC §4.11): every `put` appends a version; the prompt row holds the current one. */
export function promptRepository({ db, newId, now }: RepoContext) {
  const byName = (projectId: string | null, name: string) =>
    and(projectId === null ? isNull(prompts.project_id) : eq(prompts.project_id, projectId), eq(prompts.name, name));

  return {
    /** Creates the prompt (version 1) or appends a new version. */
    put(input: PromptPutInput): Prompt {
      return db.transaction((tx) => {
        const ts = now();
        const existing = tx.select().from(prompts).where(byName(input.project_id, input.name)).get();
        let row: PromptRow;
        if (existing) {
          row = tx
            .update(prompts)
            .set({
              body: input.body,
              version: existing.version + 1,
              updated_at: ts,
              ...(input.agent_editable !== undefined ? { agent_editable: input.agent_editable } : {}),
            })
            .where(eq(prompts.id, existing.id))
            .returning()
            .get();
        } else {
          row = tx
            .insert(prompts)
            .values({
              id: newId(),
              scope: input.project_id === null ? 'global' : 'project',
              project_id: input.project_id,
              name: input.name,
              body: input.body,
              version: 1,
              agent_editable: input.agent_editable ?? false,
              updated_at: ts,
            })
            .returning()
            .get();
        }
        tx.insert(promptVersions)
          .values({
            prompt_id: row.id,
            version: row.version,
            body: input.body,
            diff: input.diff ?? '',
            author: input.author,
            created_at: ts,
          })
          .run();
        return row;
      });
    },

    get(id: string): Prompt | undefined {
      return db.select().from(prompts).where(eq(prompts.id, id)).get();
    },

    getByName(projectId: string | null, name: string): Prompt | undefined {
      return db.select().from(prompts).where(byName(projectId, name)).get();
    },

    /** Global prompts (`null`) or the prompts of one project, by name. */
    list(projectId: string | null): Prompt[] {
      return db
        .select()
        .from(prompts)
        .where(projectId === null ? isNull(prompts.project_id) : eq(prompts.project_id, projectId))
        .orderBy(asc(prompts.name))
        .all();
    },

    /** Version history, newest first. */
    versions(promptId: string): PromptVersion[] {
      return db
        .select({
          version: promptVersions.version,
          body: promptVersions.body,
          diff: promptVersions.diff,
          author: promptVersions.author,
          created_at: promptVersions.created_at,
        })
        .from(promptVersions)
        .where(eq(promptVersions.prompt_id, promptId))
        .orderBy(desc(promptVersions.version))
        .all();
    },

    getVersion(promptId: string, version: number): PromptVersion | undefined {
      return this.versions(promptId).find((v) => v.version === version);
    },

    setAgentEditable(id: string, agentEditable: boolean): Prompt | undefined {
      return db
        .update(prompts)
        .set({ agent_editable: agentEditable, updated_at: now() })
        .where(eq(prompts.id, id))
        .returning()
        .get();
    },

    /** Deletes the prompt and its versions. */
    delete(id: string): boolean {
      return db.delete(prompts).where(eq(prompts.id, id)).run().changes > 0;
    },
  };
}

export type PromptRepository = ReturnType<typeof promptRepository>;
