ALTER TABLE `tasks` ADD `untrusted` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `tasks` ADD `external_url` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `trust_approved_by` text;