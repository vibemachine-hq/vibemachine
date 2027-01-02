import { useQuery } from '@tanstack/react-query';
import {
  MAIN_CONTROLLER_CHAT,
  type ConfigDocument,
  type ControllerChatList,
  type ControllerPendingList,
  type Run,
} from '@vibem/shared';
import { Link, useSearchParams } from 'react-router';
import { api, ApiError } from '../lib/api.js';
import { useAllProjects } from '../ui/projects.js';
import { ControllerChat, controllerModel, refreshAfter } from './controller/ControllerChat.js';
import { GlobalChats, globalChatDraft } from './controller/GlobalChats.js';
import { Empty } from './Pages.js';

/** The message waits on the master in a chat without a session yet (VM-3181): it is taken, not to be sent again. */
const isHeld = (err: unknown) =>
  err instanceof ApiError && (err.details as { reason?: string } | undefined)?.reason === 'controller_queued';

/**
 * The Controller (tasks 77, 418): one chat across all projects, nodes and accounts — several at once since
 * VM-2117 (`?chat=<id>`; none = the main chat, where inbox cards, health items and notices land).
 */
export function ControllerPage() {
  const config = useQuery({
    queryKey: ['config', 'effective'],
    queryFn: () => api.ops.getConfig({ query: { effective: true } as never }) as Promise<ConfigDocument>,
    staleTime: 30_000,
  });
  // Its internal project (task VM-613): earlier sessions load from it while there is no current session to learn it from.
  const internal = useAllProjects().data?.find((p) => p.internal)?.id;
  const [params] = useSearchParams();
  const chatId = params.get('chat') || MAIN_CONTROLLER_CHAT;
  const main = chatId === MAIN_CONTROLLER_CHAT;
  // `?chat=` of the API calls: none for the main chat (the Controller's calls as before).
  const query = main ? {} : { chat: chatId };
  return (
    // The page column of every page (DESIGN §3, VM-386): the same 1240 px as the project controller.
    <div className="mx-auto flex w-full max-w-[1240px] flex-col gap-3">
      <GlobalChats chatId={chatId}>
        {(chat, title, actions) =>
          !main && chat === undefined ? (
            <ChatGone />
          ) : (
            <ControllerChat
              key={chatId}
              title={title ?? undefined}
              titleOnPhone={false}
              chatActions={actions}
              draftKey={globalChatDraft(chatId)}
              queryKey={['controller', 'global', 'chat', chatId]}
              load={async () => {
                // No session yet is the normal empty state: ask the chat list first (VM-616, VM-2117), so the browser
                // logs no failed 404 for it. No internal project = the Controller never started.
                const pid =
                  internal ??
                  (await api.ops.listProjects({ query: { limit: 200, internal: 'true' } })).items.find(
                    (p) => p.internal,
                  )?.id;
                if (!pid) return null;
                const chats = (await api.ops.getControllerChats({})) as ControllerChatList;
                if (!chats.items.find((c) => c.id === chatId)?.run_id) return null;
                return (await api.ops.getGlobalController({ query })) as Run;
              }}
              send={async (text, attachments) =>
                (await api.ops
                  .sayGlobalController({
                    query,
                    body: { text, ...(attachments.length ? { attachments } : {}) },
                  })
                  .catch((err: unknown) => {
                    if (isHeld(err)) return null;
                    throw err;
                  })) as Run | null
              }
              loadPending={async () => (await api.ops.getGlobalControllerPending({ query })) as ControllerPendingList}
              refresh={async () => (await api.ops.refreshGlobalController({ query })) as Run}
              compact={async (instructions) =>
                (await api.ops.compactGlobalController({
                  query,
                  body: instructions ? { instructions } : {},
                })) as Run
              }
              refreshConfig={refreshAfter(config.data, 'global_controller')}
              nextModel={controllerModel(config.data)}
              scope="controller:global"
              confirmActor="controller:global"
              projectId={internal}
              history
              chat={main ? null : chatId}
              placeholder={main ? 'Describe a project to build, or ask about any project' : 'Message this chat'}
              intro={
                main ? (
                  <>
                    <p className="font-[650] text-tx">Controller</p>
                    <p className="mt-1 max-w-[72ch]">
                      It sees every project, node and account. Describe something to build and it proposes a project —
                      name, goal, milestones, first tasks — and sets it up once you agree.
                    </p>
                  </>
                ) : (
                  <>
                    <p className="font-[650] text-tx">{chat?.title ?? 'Chat'}</p>
                    <p className="mt-1 max-w-[72ch]">
                      A chat of its own with the Controller: its own session and context. Memory, the inbox and the
                      workspace are shared with the other chats; inbox cards and notices land in the main chat.
                    </p>
                  </>
                )
              }
            />
          )
        }
      </GlobalChats>
    </div>
  );
}

/** A closed or unknown chat (an old link): one line and the way back. */
function ChatGone() {
  return (
    <Empty title="Chat not found">
      This chat is closed or does not exist.{' '}
      <Link to="/controller" className="text-blue hover:underline">
        Back to the main chat
      </Link>
    </Empty>
  );
}
