ALTER TABLE `flaky_tests` ADD `seen` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `flaky_tests` SET `seen` = json_array(`last_seen_at`) WHERE `name` != '*';
