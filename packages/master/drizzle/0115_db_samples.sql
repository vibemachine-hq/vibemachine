CREATE TABLE `db_samples` (
	`by` text NOT NULL,
	`at` text NOT NULL,
	`samples` integer DEFAULT 0 NOT NULL,
	`file_bytes` integer DEFAULT 0 NOT NULL,
	`wal_bytes` integer DEFAULT 0 NOT NULL,
	`wal_max` integer DEFAULT 0 NOT NULL,
	`page_count` integer DEFAULT 0 NOT NULL,
	`freelist_pages` integer DEFAULT 0 NOT NULL,
	`tables` text,
	PRIMARY KEY(`by`, `at`)
);
