ALTER TABLE `inbox_items` ADD `cause` text;--> statement-breakpoint
CREATE INDEX `inbox_cause_idx` ON `inbox_items` (`cause`,`created_at`);