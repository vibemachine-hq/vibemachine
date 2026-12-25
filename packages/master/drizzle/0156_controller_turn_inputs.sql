CREATE TABLE `controller_turn_inputs` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`input_id` text,
	`text` text NOT NULL,
	`actor` text NOT NULL,
	`inbox_item_id` text,
	`via` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `controller_turn_inputs_run_idx` ON `controller_turn_inputs` (`run_id`);