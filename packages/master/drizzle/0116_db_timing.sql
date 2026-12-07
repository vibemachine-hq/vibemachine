ALTER TABLE `db_samples` ADD `write_count` integer;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `write_p50` real;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `write_p95` real;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `write_max` real;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `read_count` integer;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `read_p95` real;--> statement-breakpoint
ALTER TABLE `db_samples` ADD `lock_failures` integer;