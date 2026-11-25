ALTER TABLE `inbox_items` ADD `auto_resolve_after` integer;--> statement-breakpoint
ALTER TABLE `inbox_items` ADD `auto_resolve_at` text;--> statement-breakpoint
CREATE INDEX `inbox_auto_resolve_idx` ON `inbox_items` (`status`,`auto_resolve_at`);