CREATE TABLE `entity_history` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`project_id` text,
	`version` integer NOT NULL,
	`op` text NOT NULL,
	`data` text NOT NULL,
	`actor` text NOT NULL,
	`event_seq` integer,
	`at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `history_entity_idx` ON `entity_history` (`entity`,`entity_id`,`seq`);--> statement-breakpoint
CREATE INDEX `history_actor_idx` ON `entity_history` (`actor`,`at`);--> statement-breakpoint
CREATE INDEX `history_at_idx` ON `entity_history` (`at`);