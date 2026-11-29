CREATE TABLE `preferences` (
	`id` integer PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`data` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "preferences_single_row_ck" CHECK(id = 1)
);
