/** The global controller's extra chats (VM-2120); the main chat has no row. */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { controllerChats } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ControllerChatRow {
  id: string;
  project_id: string;
  title: string;
  created_by: string;
  created_at: string;
  closed_at: string | null;
}

export function controllerChatRepository({ db, newId, now }: RepoContext) {
  return {
    create(input: { project_id: string; title: string; created_by: string }): ControllerChatRow {
      return db
        .insert(controllerChats)
        .values({
          id: newId(),
          project_id: input.project_id,
          title: input.title,
          created_by: input.created_by,
          created_at: now(),
          closed_at: null,
        })
        .returning()
        .get();
    },

    get(id: string): ControllerChatRow | undefined {
      return db.select().from(controllerChats).where(eq(controllerChats.id, id)).get();
    },

    /** The project's open chats, oldest first. */
    listOpen(projectId: string): ControllerChatRow[] {
      return db
        .select()
        .from(controllerChats)
        .where(and(eq(controllerChats.project_id, projectId), isNull(controllerChats.closed_at)))
        .orderBy(asc(controllerChats.created_at), asc(controllerChats.id))
        .all();
    },

    close(id: string): ControllerChatRow | undefined {
      return db
        .update(controllerChats)
        .set({ closed_at: now() })
        .where(and(eq(controllerChats.id, id), isNull(controllerChats.closed_at)))
        .returning()
        .get();
    },
  };
}
