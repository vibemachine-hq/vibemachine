/**
 * The global controller's extra chats (VM-2120). The main chat's sessions are the runs without a chat; its row
 * (`main`, VM-2117) only keeps its title once the owner renamed it or made another chat the main one.
 */
import { and, asc, eq, isNull } from 'drizzle-orm';
import { controllerChats, controllerPending, runs } from '../schema.js';
import type { RepoContext } from './context.js';

export interface ControllerChatRow {
  id: string;
  project_id: string;
  title: string;
  created_by: string;
  created_at: string;
  closed_at: string | null;
  main: boolean;
}

/** A placeholder chat id while two chats swap their sessions (never stored after the swap). */
const SWAP = '~swap';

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
          main: false,
        })
        .returning()
        .get();
    },

    get(id: string): ControllerChatRow | undefined {
      return db.select().from(controllerChats).where(eq(controllerChats.id, id)).get();
    },

    /** The project's open chats other than the main one, oldest first. */
    listOpen(projectId: string): ControllerChatRow[] {
      return db
        .select()
        .from(controllerChats)
        .where(
          and(
            eq(controllerChats.project_id, projectId),
            isNull(controllerChats.closed_at),
            eq(controllerChats.main, false),
          ),
        )
        .orderBy(asc(controllerChats.created_at), asc(controllerChats.id))
        .all();
    },

    close(id: string): ControllerChatRow | undefined {
      return db
        .update(controllerChats)
        .set({ closed_at: now() })
        .where(and(eq(controllerChats.id, id), isNull(controllerChats.closed_at), eq(controllerChats.main, false)))
        .returning()
        .get();
    },

    /** Takes back a chat that never got its first message (VM-2397). */
    remove(id: string): void {
      db.delete(controllerChats)
        .where(and(eq(controllerChats.id, id), eq(controllerChats.main, false)))
        .run();
    },

    /** The main chat's row (VM-2117), if its title was ever set. */
    main(projectId: string): ControllerChatRow | undefined {
      return db
        .select()
        .from(controllerChats)
        .where(and(eq(controllerChats.project_id, projectId), eq(controllerChats.main, true)))
        .get();
    },

    /** Renames an open chat, or the main chat (`id` null; its row is created on first use). */
    rename(projectId: string, id: string | null, title: string, actor: string): ControllerChatRow | undefined {
      if (id) {
        return db
          .update(controllerChats)
          .set({ title })
          .where(
            and(
              eq(controllerChats.id, id),
              eq(controllerChats.project_id, projectId),
              isNull(controllerChats.closed_at),
            ),
          )
          .returning()
          .get();
      }
      const row = this.main(projectId);
      if (row) return db.update(controllerChats).set({ title }).where(eq(controllerChats.id, row.id)).returning().get();
      return db
        .insert(controllerChats)
        .values({
          id: newId(),
          project_id: projectId,
          title,
          created_by: actor,
          created_at: now(),
          closed_at: null,
          main: true,
        })
        .returning()
        .get();
    },

    /**
     * Makes the open chat `id` the main one (VM-2117): its sessions (runs and held messages) become the main chat's and
     * the main chat's become `id`'s, in one transaction; the titles swap with them. The chat ids the API shows stay put
     * (`main` is always the main chat), so the history follows the title.
     */
    swapMain(projectId: string, id: string, mainTitle: string, actor: string): boolean {
      return db.transaction((tx) => {
        const row = tx
          .select()
          .from(controllerChats)
          .where(
            and(
              eq(controllerChats.id, id),
              eq(controllerChats.project_id, projectId),
              isNull(controllerChats.closed_at),
              eq(controllerChats.main, false),
            ),
          )
          .get();
        if (!row) return false;
        // Only controller sessions change chats: the project's other runs (manual chats) keep theirs (null).
        const ctl = eq(runs.mode, 'controller');
        tx.update(runs)
          .set({ chat_id: SWAP })
          .where(and(eq(runs.project_id, projectId), ctl, isNull(runs.chat_id)))
          .run();
        tx.update(runs)
          .set({ chat_id: null })
          .where(and(eq(runs.project_id, projectId), ctl, eq(runs.chat_id, id)))
          .run();
        tx.update(runs)
          .set({ chat_id: id })
          .where(and(eq(runs.project_id, projectId), eq(runs.chat_id, SWAP)))
          .run();
        const pending = controllerPending;
        tx.update(pending)
          .set({ chat_id: SWAP })
          .where(and(eq(pending.project_id, projectId), isNull(pending.chat_id)))
          .run();
        tx.update(pending)
          .set({ chat_id: null })
          .where(and(eq(pending.project_id, projectId), eq(pending.chat_id, id)))
          .run();
        tx.update(pending)
          .set({ chat_id: id })
          .where(and(eq(pending.project_id, projectId), eq(pending.chat_id, SWAP)))
          .run();
        tx.update(controllerChats).set({ title: mainTitle }).where(eq(controllerChats.id, id)).run();
        const main = tx
          .select()
          .from(controllerChats)
          .where(and(eq(controllerChats.project_id, projectId), eq(controllerChats.main, true)))
          .get();
        if (main) {
          tx.update(controllerChats).set({ title: row.title }).where(eq(controllerChats.id, main.id)).run();
        } else {
          tx.insert(controllerChats)
            .values({
              id: newId(),
              project_id: projectId,
              title: row.title,
              created_by: actor,
              created_at: now(),
              closed_at: null,
              main: true,
            })
            .run();
        }
        return true;
      });
    },
  };
}
