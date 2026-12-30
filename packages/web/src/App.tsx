/**
 * Web UI root (task 60): query client, auth gate, live events, router and the shell. `routes` is separate from the
 * router so tests render it inside a `MemoryRouter` / `StaticRouter`.
 */
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { AuthGate, ME_KEY } from './auth/AuthGate.js';
import { EventsProvider } from './lib/events.js';
import { ApiError } from './lib/api.js';
import { useNow } from './lib/pageClock.js';
import { MorePage, NotFoundPage } from './pages/Pages.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { PictureViewerHost } from './ui/pictureViewer.js';
import { Shell } from './shell/Shell.js';
import { ModelCatalogProvider } from './ui/ModelCatalogProvider.js';
import { ErrorBoundary } from './ui/ErrorBoundary.js';
import { useBackTracking } from './ui/backClose.js';
import { lazyPage, usePagePreload } from './ui/lazyPage.js';

const ActivityHub = lazyPage(() => import('./pages/ActivityHub.js').then((m) => m.ActivityHub));
const ActivityRedirect = lazyPage(() => import('./pages/ActivityHub.js').then((m) => m.ActivityRedirect));
const ControllerPage = lazyPage(() => import('./pages/ControllerPage.js').then((m) => m.ControllerPage));
const GalleryPage = lazyPage(() => import('./pages/gallery/GalleryPage.js').then((m) => m.GalleryPage));
const GlobalPipelines = lazyPage(() => import('./pages/pipelines/PipelinesPage.js').then((m) => m.GlobalPipelines));
const GlossaryPage = lazyPage(() => import('./ui/Glossary.js').then((m) => m.GlossaryPage));
const DashboardPage = lazyPage(() => import('./pages/DashboardPage.js').then((m) => m.DashboardPage));
const InboxPage = lazyPage(() => import('./pages/InboxPage.js').then((m) => m.InboxPage));
const NeedsMePage = lazyPage(() => import('./pages/NeedsMePage.js').then((m) => m.NeedsMePage));
const ProjectsPage = lazyPage(() => import('./pages/ProjectsPage.js').then((m) => m.ProjectsPage));
const SearchPage = lazyPage(() => import('./pages/SearchPage.js').then((m) => m.SearchPage));
const SharePage = lazyPage(() => import('./pages/SharePage.js').then((m) => m.SharePage));
const IntegrationsPage = lazyPage(() =>
  import('./pages/integrations/IntegrationsPage.js').then((m) => m.IntegrationsPage),
);
const NodesPage = lazyPage(() => import('./pages/NodesPage.js').then((m) => m.NodesPage));
const SettingsPage = lazyPage(() => import('./pages/settings/GlobalSettings.js').then((m) => m.GlobalSettings));
const UsagePage = lazyPage(() => import('./pages/UsagePage.js').then((m) => m.UsagePage));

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
  usePagePreload();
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
        <Route path="/gallery" element={<GalleryPage />} />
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
                  <PictureViewerHost />
                </BrowserRouter>
              </ModelCatalogProvider>
            </EventsProvider>
          )}
        </AuthGate>
      </ErrorBoundary>
    </QueryClientProvider>
  );
}
