CREATE TABLE `telegram_messages` (
	`chat_id` text NOT NULL,
	`message_id` integer NOT NULL,
	`item_id` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`chat_id`, `message_id`)
);
