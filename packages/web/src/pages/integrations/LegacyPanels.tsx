/**
 * The panels the Integrations tabs took over (task VM-1038, SPEC §17.44.7): until the adapters move (M14–M17) the
 * legacy records stay the source of truth, so each tab hosts the page that edits them — Git: git providers, remote
 * test, SSH host keys and the `git.*` keys; Registry: the registry setting and usage; Notifications: web
 * push devices and the built-in channels' switches and tests (their settings are integrations since VM-1693); AI: the Accounts page; MCP: the MCP catalog; Trackers: the issue intake (VM-1757). Config cards share one Save bar.
 */
import type { ReactNode } from 'react';
import { errorMessage } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigSaveBar, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { DanglingProvider } from '../../ui/dangling.js';
import { Note } from '../../ui/kit.js';
import { AccountsPage } from '../AccountsPage.js';
import { IssueIntakeCard } from './IssueIntake.js';
import { McpSettings } from '../mcp/McpSettings.js';
import { GitSettings } from '../settings/GitSettings.js';
import { useGlobalSettingsEditing } from '../settings/GlobalSettings.js';
import { NotificationChannels } from '../settings/NotificationsSettings.js';
import { RegistrySettings } from '../settings/RegistrySettings.js';
import { GitConfigFolds } from './GitConfigFolds.js';
import { RegistryUsageCard } from '../settings/RegistryUsageCard.js';

/** A panel built from the global config: waits for it, then shares one edit state and Save bar. */
function ConfigPanel({ children }: { children: (rows: readonly ConfigRow[], editing: ConfigEditing) => ReactNode }) {
  const { doc, rows, editing } = useGlobalSettingsEditing();
  if (doc.error) return <Note tone="red">{errorMessage(doc.error)}</Note>;
  if (!doc.data) return <Note>Loading…</Note>;
  return (
    <DanglingProvider projectId={null}>
      <div className="flex min-w-0 flex-col gap-3">
        {children(rows, editing)}
        <ConfigSaveBar editing={editing} />
      </div>
    </DanglingProvider>
  );
}

/** The panel of a tab, or null when the tab has none (Deploy, Secrets). */
export function LegacyPanel({ tab, onAdd }: { tab: string; onAdd?: () => void }) {
  switch (tab) {
    case 'git':
      return (
        <ConfigPanel>
          {(rows, editing) => (
            <>
              <GitSettings />
              <GitConfigFolds rows={rows} editing={editing} />
            </>
          )}
        </ConfigPanel>
      );
    case 'registry':
      return (
        <ConfigPanel>
          {(rows, editing) => (
            <>
              <RegistrySettings rows={rows} editing={editing} layer="global" />
              <RegistryUsageCard />
            </>
          )}
        </ConfigPanel>
      );
    case 'notifications':
      return (
        <ConfigPanel>
          {(rows, editing) => <NotificationChannels rows={rows} editing={editing} onAdd={onAdd} />}
        </ConfigPanel>
      );
    case 'ai':
      return <AccountsPage />;
    // Not a panel tab (its cards stay as they are): the Trackers tab shows the issue intake under them (VM-1757).
    case 'trackers':
      return (
        <ConfigPanel>{(rows, editing) => <IssueIntakeCard rows={rows} editing={editing} layer="global" />}</ConfigPanel>
      );
    case 'mcp':
      return <McpSettings {...(onAdd ? { onAddIntegration: onAdd } : {})} />;
    default:
      return null;
  }
}
