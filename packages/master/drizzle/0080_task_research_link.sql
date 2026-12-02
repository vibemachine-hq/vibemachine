ALTER TABLE `tasks` ADD `for_task_id` text REFERENCES tasks(id) ON DELETE set null;--> statement-breakpoint
ALTER TABLE `tasks` ADD `allow_tasks` integer DEFAULT false NOT NULL;