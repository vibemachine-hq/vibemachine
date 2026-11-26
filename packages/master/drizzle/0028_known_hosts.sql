CREATE TABLE `known_hosts` (
	`host` text PRIMARY KEY NOT NULL,
	`keys` text NOT NULL,
	`pending_keys` text,
	`pinned_at` text NOT NULL,
	`changed_at` text
);
