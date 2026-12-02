CREATE TABLE `inbox_secrets` (
	`inbox_id` text PRIMARY KEY NOT NULL,
	`entries` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`inbox_id`) REFERENCES `inbox_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `inbox_items` ADD `has_owner_value` integer DEFAULT false NOT NULL;