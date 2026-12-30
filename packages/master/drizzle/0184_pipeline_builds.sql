ALTER TABLE `build_installs` ADD `pipeline_run_id` text;--> statement-breakpoint
ALTER TABLE `builds` ADD `pipeline_run_id` text;--> statement-breakpoint
ALTER TABLE `pipeline_runs` ADD `builds` text;--> statement-breakpoint
ALTER TABLE `pipelines` ADD `builds` text DEFAULT '[]' NOT NULL;