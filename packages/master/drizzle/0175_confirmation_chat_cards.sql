-- Confirmations as cards in the chat of the session that asked (task VM-3111). Only calls still open get their session:
-- outcomes from before are not told again.
ALTER TABLE `confirmations` ADD `run_id` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `asked_again_at` text;--> statement-breakpoint
CREATE INDEX `confirmations_run_idx` ON `confirmations` (`run_id`);--> statement-breakpoint
UPDATE `confirmations` SET `run_id` = json_extract(`request`, '$.run_id') WHERE `state` IN ('pending', 'running');
