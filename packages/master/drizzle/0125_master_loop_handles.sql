ALTER TABLE `master_samples` ADD `loop_p50_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `loop_p99_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `loop_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `loop_p99_max` real;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `handles_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `handles_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `master_samples` ADD `handles_max` integer;