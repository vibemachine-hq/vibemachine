-- VM-1608: `parallel.tests` defaults to beside_dev (was `concurrent_test: false`). An installation that already ran
-- work and whose global config never chose gets one low-urgency notice; fresh installs (no runs yet) get none.
INSERT OR IGNORE INTO `inbox_items` (`id`, `project_id`, `type`, `title`, `context`, `options`, `default_option`, `urgency`, `blocking`, `task_ids`, `dedup_key`, `status`, `auto_resolve_at`, `thread`, `created_by`, `created_at`)
SELECT '01M9MD0000000000000000VM16', NULL, 'notice', 'Default changed: tests now run beside dev',
  'Workflow v2 (VM-1608): `parallel.tests` replaces `parallel.concurrent_test` and defaults to `beside_dev` — the next work cycle fills while the previous one is tested, and test passes verify the tasks merged before they started. Your global config never chose, so this applies to every project that did not either.' || char(10) || char(10) ||
  'Set `parallel.tests: exclusive` (Settings › Resources) to keep the old way: a test pass runs alone and dev runs wait until it ends.',
  '[{"key":"ok","label":"OK"}]', 'ok', 'low', 0, '[]', 'config-default:parallel.tests', 'open',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days'), '[]', 'system:config-migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM `runs`)
  AND NOT EXISTS (
    SELECT 1 FROM `config`
    WHERE json_extract(`data`, '$.parallel.concurrent_test') IS NOT NULL OR json_extract(`data`, '$.parallel.tests') IS NOT NULL
  );
