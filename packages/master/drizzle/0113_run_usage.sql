CREATE TABLE `run_usage` (
	`hour` text NOT NULL,
	`run_id` text NOT NULL,
	`model` text NOT NULL,
	`input` integer DEFAULT 0 NOT NULL,
	`output` integer DEFAULT 0 NOT NULL,
	`cache_read` integer DEFAULT 0 NOT NULL,
	`cache_write` integer DEFAULT 0 NOT NULL,
	`reasoning` integer DEFAULT 0 NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL,
	`unpriced` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`hour`, `run_id`, `model`)
);
--> statement-breakpoint
CREATE INDEX `run_usage_hour_ix` ON `run_usage` (`hour`);--> statement-breakpoint
-- Backfill (task VM-1007): each run's totals so far, at the hour it started.
INSERT OR IGNORE INTO `run_usage` (`hour`, `run_id`, `model`, `input`, `output`, `cache_read`, `cache_write`, `reasoning`, `requests`, `cost_usd`, `unpriced`)
SELECT substr(coalesce(`started_at`, `created_at`), 1, 13) || ':00:00.000Z', `id`, `model`,
  coalesce(json_extract(`usage`, '$.input'), 0), coalesce(json_extract(`usage`, '$.output'), 0),
  coalesce(json_extract(`usage`, '$.cache_read'), 0), coalesce(json_extract(`usage`, '$.cache_write'), 0),
  coalesce(json_extract(`usage`, '$.reasoning'), 0), coalesce(json_extract(`usage`, '$.requests'), 0),
  coalesce(json_extract(`usage`, '$.cost_usd'), 0), CASE WHEN json_extract(`usage`, '$.cost_unknown') THEN 1 ELSE 0 END
FROM `runs`
WHERE coalesce(json_extract(`usage`, '$.input'), 0) + coalesce(json_extract(`usage`, '$.output'), 0) + coalesce(json_extract(`usage`, '$.cost_usd'), 0) > 0;
