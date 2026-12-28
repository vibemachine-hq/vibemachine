CREATE INDEX `tasks_project_updated_idx` ON `tasks` (`project_id`,`updated_at`);--> statement-breakpoint
CREATE INDEX `tasks_project_closed_idx` ON `tasks` (`project_id`,coalesce("done_at", "updated_at")) WHERE status IN ('done', 'cancelled');
