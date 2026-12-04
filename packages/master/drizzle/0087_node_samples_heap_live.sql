ALTER TABLE `node_samples` ADD `agent_heap_live_sum` real DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `node_samples` ADD `agent_heap_live_n` integer DEFAULT 0 NOT NULL;