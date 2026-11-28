ALTER TABLE `push_subscriptions` ADD `label` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `user_agent` text;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `last_ok_at` text;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `failures` integer DEFAULT 0 NOT NULL;