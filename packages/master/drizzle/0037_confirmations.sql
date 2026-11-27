CREATE TABLE `confirmations` (
	`inbox_item_id` text PRIMARY KEY NOT NULL,
	`actor` text NOT NULL,
	`operation_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`created_at` text NOT NULL,
	`consumed_at` text,
	FOREIGN KEY (`inbox_item_id`) REFERENCES `inbox_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `confirmations_actor_idx` ON `confirmations` (`actor`,`fingerprint`);