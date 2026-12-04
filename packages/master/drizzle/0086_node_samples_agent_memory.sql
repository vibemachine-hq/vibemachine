ALTER TABLE `node_samples` ADD `agent_rss_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_rss_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_rss_max` real;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_heap_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_heap_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_heap_max` real;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_heap_limit_mb` real;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_used_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_used_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_used_max` real;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_file_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_file_n` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_limit_mb` real;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_with_master` integer DEFAULT false NOT NULL;