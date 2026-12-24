/**
 * Section pages of the shell (task 60). Each section gets its real screen in its own M4 task (Dashboard 61,
 * Projects 62, Inbox 67, Activity 68, Nodes/Accounts/Settings 71, Search 72); until then a page says what will appear.
 */
import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { NAV, NAV_LOW, PHONE_TABS, navFor } from '../shell/nav.js';
import { useSimple } from '../ui/uiMode.js';
import {
  InstallButton,
  MORE_ROW,
  SignOutButton,
  ThemeButton,
  UiModeButton,
  useOpenInboxCount,
} from '../shell/Shell.js';
import { Badge } from '../shell/SidebarProjects.js';
import { useQuery } from '@tanstack/react-query';
import {
  MAIN_CONTROLLER_CHAT,
  type ConfigDocument,
  type ControllerChatList,
  type ControllerPendingList,
  type Run,
} from '@vibem/shared';
import { api } from '../lib/api.js';
import { ControllerChat, controllerModel, refreshAfter } from './controller/ControllerChat.js';
import { GlobalChats, globalChatDraft } from './controller/GlobalChats.js';
import { GlobalSettings } from './settings/GlobalSettings.js';
import { useAllProjects } from '../ui/projects.js';

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mx-auto mt-10 max-w-[520px] rounded-lg border border-dashed border-bd bg-s1 p-6 text-center max-md:mt-4">
      <h2 className="mb-1.5 text-[16px] font-[650]">{title}</h2>
      <div className="text-tx2">{children}</div>
    </section>
  );
}

/**
 * The Controller (tasks 77, 418): one chat across all projects, nodes and accounts — up to 5 of them at once since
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
                (await api.ops.sayGlobalController({
                  query,
                  body: { text, ...(attachments.length ? { attachments } : {}) },
                })) as Run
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

export { JobsPage } from './JobsPage.js';

export function SettingsPage() {
  return <GlobalSettings />;
}

export function MorePage() {
  // Everything that is not a phone tab, in NAV order: the Inbox first since 'Needs me' took its tab (VM-1752).
  // Simple mode (VM-1779) lists only its entries; the switch below brings the rest back.
  const simple = useSimple();
  const rest = navFor(NAV, simple).filter((n) => !(PHONE_TABS as readonly string[]).includes(n.to));
  const NavLowIcon = NAV_LOW.icon;
  // The Inbox's open count on its row (VM-1752: the Inbox left the tab bar for 'Needs me').
  const inbox = useOpenInboxCount();
  return (
    <div className="mx-auto max-w-[520px]">
      <ul className="overflow-hidden rounded-xl border border-bd bg-s1">
        {rest.map((n) => {
          const Icon = n.icon;
          return (
            <li key={n.to} className="border-b border-bd last:border-b-0">
              <Link to={n.to} className="flex h-12 items-center gap-3 px-4 text-tx">
                <Icon size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
                {n.label}
                {n.badge === 'inbox' ? (
                  <span className="ml-auto">
                    <Badge n={inbox} />
                  </span>
                ) : null}
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="mt-4 flex flex-col divide-y divide-bd overflow-hidden rounded-xl border border-bd bg-s1">
        {/* Activity, Jobs and History: one page with three tabs (VM-1006), the sidebar's icon (VM-1245). */}
        {simple ? null : (
          <Link to={NAV_LOW.to} className={MORE_ROW}>
            <NavLowIcon size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
            {NAV_LOW.label}
          </Link>
        )}
        <Link to="/settings?section=about" className={MORE_ROW}>
          <Info size={18} strokeWidth={1.8} className="text-tx2" aria-hidden="true" />
          About
        </Link>
        <InstallButton row />
        <UiModeButton row />
        <ThemeButton row />
        <SignOutButton row />
      </div>
    </div>
  );
}

export function NotFoundPage() {
  const { pathname } = useLocation();
  return (
    <Empty title="Page not found">
      Nothing lives at <span className="font-mono text-[12px] break-all">{pathname}</span>.{' '}
      <Link to="/" className="text-blue hover:underline">
        Go to the dashboard
      </Link>
    </Empty>
  );
}
