import type { Memory, MemoryKind, MemorySource } from '@vibem/shared';
import { and, desc, eq } from 'drizzle-orm';
import { memories } from '../schema.js';
import { defined, hasKeys, type RepoContext, bump } from './context.js';

export interface MemoryInput {
  project_id: string;
  kind: MemoryKind;
  title: string;
  body?: string;
  tags?: string[];
  task_ids?: string[];
  source: MemorySource;
}

export type MemoryUpdate = Partial<Pick<Memory, 'title' | 'body' | 'tags' | 'task_ids' | 'superseded_by'>>;

export interface MemoryListFilter {
  kind?: MemoryKind;
  /** Entries carrying this tag. */
  tag?: string;
  /** Hide entries that have been superseded. */
  current_only?: boolean;
}

export function memoryRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: MemoryInput): Memory {
      return db
        .insert(memories)
        .values({
          id: newId(),
          project_id: input.project_id,
          kind: input.kind,
          title: input.title,
          body: input.body ?? '',
          tags: input.tags ?? [],
          task_ids: input.task_ids ?? [],
          source: input.source,
          created_at: now(),
          superseded_by: null,
        })
        .returning()
        .get();
    },

    get(id: string): Memory | undefined {
      return db.select().from(memories).where(eq(memories.id, id)).get();
    },

    /** Newest first. */
    list(projectId: string, filter: MemoryListFilter = {}): Memory[] {
      const rows = db
        .select()
        .from(memories)
        .where(and(eq(memories.project_id, projectId), filter.kind ? eq(memories.kind, filter.kind) : undefined))
        .orderBy(desc(memories.created_at), desc(memories.id))
        .all();
      return rows.filter(
        (m) =>
          (filter.tag === undefined || m.tags.includes(filter.tag)) &&
          (!filter.current_only || m.superseded_by === null),
      );
    },

    update(id: string, patch: MemoryUpdate): Memory | undefined {
      const values = defined(patch);
      if (!hasKeys(values)) return this.get(id);
      return db
        .update(memories)
        .set({ ...values, ...bump() })
        .where(eq(memories.id, id))
        .returning()
        .get();
    },

    delete(id: string): boolean {
      return db.delete(memories).where(eq(memories.id, id)).run().changes > 0;
    },
  };
}

export type MemoryRepository = ReturnType<typeof memoryRepository>;
