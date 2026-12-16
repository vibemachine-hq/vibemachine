/**
 * Paste-import of MCP configs (task 138, DESIGN "inline Import JSON panel"): a Claude `.mcp.json` or Codex
 * `[mcp_servers.*]` snippet is previewed first (`dry_run`) — parsed servers, secrets that will move to the vault, skipped
 * entries — and imported with "Move secrets & import".
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { McpImportResult } from '@vibem/shared';
import { useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import { plural } from '../../ui/format.js';
import { Card, CardHeader, ErrorLine, Pill } from '../../ui/kit.js';
import { useProjects } from '../../ui/projects.js';
import { Button } from '../controls.js';
import { MCP_KEY } from './model.js';

export function McpImport({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const projects = useProjects();
  const [text, setText] = useState('');
  const [project, setProject] = useState('');
  const [replace, setReplace] = useState(false);
  const run = useMutation({
    mutationFn: (dry: boolean) =>
      api.ops.importMcp({
        body: { text, dry_run: dry, replace, ...(project ? { project } : {}) },
      }) as Promise<McpImportResult>,
    onSuccess: (r) => {
      if (r.dry_run) return;
      // The pasted config may hold literal secrets that now live in the vault: do not leave them on screen.
      setText('');
      void qc.invalidateQueries({ queryKey: MCP_KEY });
    },
  });
  const r = run.data;
  const reset = () => run.reset();
  return (
    <Card>
      <CardHeader
        title="Import MCP servers"
        right={
          <Button onClick={onClose} label="Close import">
            Close
          </Button>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3">
        <label className="flex flex-col gap-1">
          <span className="text-[12px] text-tx3">
            Paste a Claude Code <code className="font-mono">.mcp.json</code> or Codex{' '}
            <code className="font-mono">config.toml</code> snippet
          </span>
          <textarea
            aria-label="MCP config to import"
            value={text}
            rows={8}
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            onChange={(e) => {
              setText(e.target.value);
              reset();
            }}
            placeholder={'{\n  "mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/mcp" }\n  }\n}'}
            className="w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 py-2 font-mono text-[12px] text-tx placeholder:text-tx3"
          />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1.5 text-[13px]">
            <span className="text-tx3">For</span>
            <select
              aria-label="Import scope"
              value={project}
              onChange={(e) => {
                setProject(e.target.value);
                reset();
              }}
              className="h-8 max-w-[220px] rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
            >
              <option value="">all projects</option>
              {(projects.data ?? []).map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-[13px]">
            <input
              type="checkbox"
              checked={replace}
              onChange={(e) => {
                setReplace(e.target.checked);
                reset();
              }}
            />
            Replace existing
          </label>
          <span className="flex-1" />
          <Button onClick={() => run.mutate(true)} disabled={!text.trim() || run.isPending}>
            Preview
          </Button>
          <Button
            kind="primary"
            onClick={() => run.mutate(false)}
            disabled={!r || !r.dry_run || r.servers.length === 0 || run.isPending}
          >
            {r?.secrets.length ? 'Move secrets & import' : 'Import'}
          </Button>
        </div>
        {run.error ? <ErrorLine className="text-[13px]">{errorMessage(run.error)}</ErrorLine> : null}
        {r ? (
          <div className="flex flex-col gap-2 text-[13px]" aria-label="Import preview">
            {!r.dry_run ? (
              <p className="text-green">{`Imported: ${r.created.join(', ') || 'nothing'}`}</p>
            ) : (
              <p className="text-tx2">{`${r.format === 'claude' ? 'Claude' : 'Codex'} config · ${plural(r.servers.length, 'server')}`}</p>
            )}
            <ul className="flex flex-col gap-1">
              {r.servers.map((s) => (
                <li key={s.name} className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold">{s.name}</span>
                  <Pill tone="tx3" mono>
                    {s.transport}
                  </Pill>
                  <span className="min-w-0 truncate font-mono text-[12px] text-tx2">
                    {s.url ?? [s.command, ...(s.args ?? [])].filter(Boolean).join(' ')}
                  </span>
                </li>
              ))}
            </ul>
            {r.secrets.length ? (
              <p className="text-yellow [overflow-wrap:anywhere]">
                {`Secrets found — ${r.dry_run ? 'they will move' : 'moved'} to the vault: `}
                {r.secrets.map((x) => `${x.server}.${x.field} → ${x.secret}`).join(', ')}
              </p>
            ) : null}
            {r.skipped.length ? (
              <p className="text-tx3">{`Skipped: ${r.skipped.map((x) => `${x.name} (${x.reason})`).join(', ')}`}</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </Card>
  );
}
