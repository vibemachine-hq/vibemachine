/**
 * Web UI root (task 60): query client, auth gate, live events, router and the shell. `routes` is separate from the
 * router so tests render it inside a `MemoryRouter` / `StaticRouter`.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router';
import { AuthGate } from './auth/AuthGate.js';
import { EventsProvider } from './lib/events.js';
import { ApiError } from './lib/api.js';
import { ControllerPage, JobsPage, MorePage, NotFoundPage, SettingsPage } from './pages/Pages.js';
import { ActivityPage } from './pages/ActivityPage.js';
import { DashboardPage } from './pages/DashboardPage.js';
import { InboxPage } from './pages/InboxPage.js';
import { IntegrationsPage } from './pages/integrations/IntegrationsPage.js';
import { NodesPage } from './pages/NodesPage.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { SearchPage } from './pages/SearchPage.js';
import { HistoryPage } from './pages/HistoryPage.js';
import { UsagePage } from './pages/UsagePage.js';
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
        <Route path="/activity" element={<ActivityPage />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/:slug/*" element={<ProjectPage />} />
        <Route path="/controller" element={<ControllerPage />} />
        <Route path="/nodes/*" element={<NodesPage />} />
        <Route path="/integrations" element={<Navigate to="/integrations/git" replace />} />
        <Route path="/integrations/:tab" element={<IntegrationsPage />} />
        <Route path="/accounts" element={<AccountsRedirect />} />
        <Route path="/jobs" element={<JobsPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/settings/*" element={<SettingsPage />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="/more" element={<MorePage />} />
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
