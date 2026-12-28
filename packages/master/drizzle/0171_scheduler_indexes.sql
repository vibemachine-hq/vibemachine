CREATE INDEX `runs_project_status_idx` ON `runs` (`project_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `tasks_project_cycle_idx` ON `tasks` (`project_id`,`cycle_seq`,`status`);