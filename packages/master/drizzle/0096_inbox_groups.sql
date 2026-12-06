ALTER TABLE `inbox_items` ADD `group_key` text;--> statement-breakpoint
ALTER TABLE `inbox_items` ADD `recommended_option` text;--> statement-breakpoint
CREATE INDEX `inbox_group_idx` ON `inbox_items` (`group_key`);