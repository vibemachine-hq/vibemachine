ALTER TABLE `lanes` ADD `ordered` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `lanes` ADD `order_policy` text DEFAULT 'stop' NOT NULL;--> statement-breakpoint
ALTER TABLE `lanes` ADD `wait_for_merge` integer DEFAULT false NOT NULL;