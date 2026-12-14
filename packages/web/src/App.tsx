/**
 * Web UI root (task 60): query client, auth gate, live events, router and the shell. `routes` is separate from the
 * router so tests render it inside a `MemoryRouter` / `StaticRouter`.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router';
import { AuthGate } from './auth/AuthGate.js';
import { EventsProvider } from './lib/events.js';
import { ApiError } from './lib/api.js';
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

export function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // 4xx answers do not get better by retrying; network errors and 5xx do (master restart).
        retry: (count, err) => count < 3 && !(err instanceof ApiError && err.status >= 400 && err.status < 500),
        refetchOnWindowFocus: true,
      },
    },
  });
}

export function AppRoutes() {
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
      <AuthGate>
        {() => (
          <EventsProvider enabled>
            <BrowserRouter>
              <AppRoutes />
            </BrowserRouter>
          </EventsProvider>
        )}
      </AuthGate>
    </QueryClientProvider>
  );
}
