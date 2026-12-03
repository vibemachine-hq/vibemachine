ALTER TABLE `probes` ADD `test_run_id` text;--> statement-breakpoint
ALTER TABLE `probes` ADD `test_machine_id` text;--> statement-breakpoint
ALTER TABLE `provision_sessions` ADD `test_machine_id` text;--> statement-breakpoint
ALTER TABLE `provision_tokens` ADD `test_run_id` text;--> statement-breakpoint
ALTER TABLE `provision_tokens` ADD `test_machine_id` text;