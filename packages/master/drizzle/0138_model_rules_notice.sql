-- VM-1674 (part of VM-1660): the built-in model rules "type chore → sonnet low" and "80 % of the daily budget →
-- sonnet low" are removed. An installation that already ran work and whose global config does not store its own
-- `model_policy.rules` used them: it gets one low-urgency notice; fresh installs (no runs yet) get none. Stored copies
-- of the two rules are dropped by the config migration sweep with a notice of their own.
INSERT OR IGNORE INTO `inbox_items` (`id`, `project_id`, `type`, `title`, `context`, `options`, `default_option`, `urgency`, `blocking`, `task_ids`, `dedup_key`, `status`, `auto_resolve_at`, `thread`, `created_by`, `created_at`)
SELECT '01M9NE00000000000000VM1674', NULL, 'notice', 'Default changed: two built-in model rules removed',
  'VibeMachine removed two built-in `model_policy.rules` (VM-1660, proposal VM-1597 §3.6); your global config uses the built-in rules, so this applies to every project that does not set its own:' || char(10) || char(10) ||
  '- "chore: cheaper model" (type chore → claude-sonnet-5-5, effort low): it also caught large chores; size S tasks get the cheaper model (VM-1659).' || char(10) ||
  '- "80 % of the daily budget spent: cheaper model": inert without `budget.daily_usd`.' || char(10) || char(10) ||
  'Chores of size M and L now run on the mode profile. To get a rule back, add it under Settings › Model policy rules (conditions `types: [chore]` or `min_budget_pct: 80`).',
  '[{"key":"ok","label":"OK"}]', 'ok', 'low', 0, '[]', 'config-default:model_policy.rules', 'open',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+7 days'), '[]', 'system:config-migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE EXISTS (SELECT 1 FROM `runs`)
  AND NOT EXISTS (SELECT 1 FROM `config` WHERE json_extract(`data`, '$.model_policy.rules') IS NOT NULL);
