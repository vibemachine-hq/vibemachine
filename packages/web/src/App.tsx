/**
 * Web UI root (task 60): query client, auth gate, live events, router and the shell. `routes` is separate from the
 * router so tests render it inside a `MemoryRouter` / `StaticRouter`.
 */
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router';
import { AuthGate, ME_KEY } from './auth/AuthGate.js';
import { EventsProvider } from './lib/events.js';
import { ApiError } from './lib/api.js';
import { useNow } from './lib/pageClock.js';
import { ControllerPage, MorePage, NotFoundPage, SettingsPage } from './pages/Pages.js';
import { ActivityHub, ActivityRedirect } from './pages/ActivityHub.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { InboxPage } from './pages/InboxPage.js';
import { NeedsMePage } from './pages/NeedsMePage.js';
import { IntegrationsPage } from './pages/integrations/IntegrationsPage.js';
import { GlobalPipelinesTitle, PipelinesPage } from './pages/pipelines/PipelinesPage.js';
import { NodesPage } from './pages/NodesPage.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { SearchPage } from './pages/SearchPage.js';
import { SharePage } from './pages/SharePage.js';
import { UsagePage } from './pages/UsagePage.js';
import { GlossaryPage } from './ui/Glossary.js';
import { Shell } from './shell/Shell.js';
import { ModelCatalogProvider } from './ui/ModelCatalogProvider.js';
import { ErrorBoundary } from './ui/ErrorBoundary.js';
import { useBackTracking } from './ui/backClose.js';

/**
 * A 401 on any read or write means the session may have ended (signed out elsewhere, a password change; VM-2089): ask
 * `/auth/me` again, so the gate shows the sign-in instead of "Authentication required." on every card.
 */
export function onUnauthorized(client: QueryClient, err: unknown, key?: readonly unknown[]): void {
  if (!(err instanceof ApiError) || err.status !== 401) return;
  if (key && key[0] === ME_KEY[0]) return;
  void client.invalidateQueries({ queryKey: ME_KEY });
}

export function makeQueryClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError: (err, query) => onUnauthorized(client, err, query.queryKey) }),
    mutationCache: new MutationCache({ onError: (err) => onUnauthorized(client, err) }),
    defaultOptions: {
      queries: {
        // 4xx answers do not get better by retrying; network errors and 5xx do (master restart).
        retry: (count, err) => count < 3 && !(err instanceof ApiError && err.status >= 400 && err.status < 500),
        refetchOnWindowFocus: true,
      },
      // An action is sent now or fails now (VM-2090): TanStack's default 'online' mode paused it while the browser was
      // offline ("Saving…" forever) and sent it when the connection returned, even after its dialog was cancelled.
      mutations: { networkMode: 'always' },
    },
  });
  return client;
}

export function AppRoutes() {
  useBackTracking();
  // Renders the shell and the page again as time passes, so "7 min ago" and "2 h left" stay right on a page left open
  // (VM-2704). A component put behind `memo()` needs a clock of its own; a query key must not hold the bare time.
  useNow(30_000);
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<DashboardPage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/needs-me" element={<NeedsMePage />} />
        <Route path="/activity" element={<ActivityHub tab="activity" />} />
        <Route path="/activity/jobs" element={<ActivityHub tab="jobs" />} />
        <Route path="/activity/history" element={<ActivityHub tab="history" />} />
        {/* Old links of the separate pages (VM-1006): their tab, query and hash kept. */}
        <Route path="/jobs" element={<ActivityRedirect tab="jobs" />} />
        <Route path="/history" element={<ActivityRedirect tab="history" />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:slug/*" element={<ProjectPage />} />
        <Route path="/controller" element={<ControllerPage />} />
        <Route path="/nodes/*" element={<NodesPage />} />
        <Route path="/pipelines/*" element={<GlobalPipelines />} />
        <Route path="/integrations" element={<Navigate to="/integrations/git" replace />} />
        <Route path="/integrations/:tab" element={<IntegrationsPage />} />
        <Route path="/accounts" element={<AccountsRedirect />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/glossary" element={<GlossaryPage />} />
        <Route path="/settings/*" element={<SettingsPage />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/more" element={<MorePage />} />
        <Route path="/share" element={<SharePage />} />
        {/* A bookmarked or typed sign-in URL: the sign-in screen shows on any path, afterwards go home (task 465). */}
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Shell>
  );
}

/** The global Pipelines page (VM-990): every pipeline; the global ones are edited here. */
function GlobalPipelines() {
  const { '*': sub = '' } = useParams();
  return (
    <div className="mx-auto flex max-w-[1240px] flex-col gap-3">
      <GlobalPipelinesTitle sub={sub} />
      <PipelinesPage project={null} sub={sub} />
    </div>
  );
}

/** `/accounts` moved to Integrations › AI (task VM-1038); the query (`?view=logins`, …) is kept. */
function AccountsRedirect() {
  const { search, hash } = useLocation();
  return <Navigate to={{ pathname: '/integrations/ai', search, hash }} replace />;
}

export function App({ client = makeQueryClient() }: { client?: QueryClient }) {
  return (
    <QueryClientProvider client={client}>
      {/* The last line of defence (VM-2095): an error in the shell itself shows a message, never a blank page. */}
      <ErrorBoundary scope="app">
        <AuthGate>
          {(_me, signedOut) => (
            // Signed out under the overlay: no reconnect loop; signing in again connects at once (VM-2089).
            <EventsProvider enabled={!signedOut}>
              <ModelCatalogProvider enabled={!signedOut}>
                <BrowserRouter>
                  <AppRoutes />
                </BrowserRouter>
              </ModelCatalogProvider>
            </EventsProvider>
          )}
        </AuthGate>
      </ErrorBoundary>
    </QueryClientProvider>
  );
}
