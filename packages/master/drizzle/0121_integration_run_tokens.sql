CREATE TABLE `integration_run_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`integration_id` text NOT NULL,
	`run_id` text NOT NULL,
	`token_ref` text NOT NULL,
	`expires_at` text,
	`created_at` text NOT NULL,
	`revoked_at` text,
	`revoke_error` text
);
--> statement-breakpoint
CREATE INDEX `integration_run_tokens_run_idx` ON `integration_run_tokens` (`run_id`);--> statement-breakpoint
CREATE INDEX `integration_run_tokens_open_idx` ON `integration_run_tokens` (`revoked_at`);