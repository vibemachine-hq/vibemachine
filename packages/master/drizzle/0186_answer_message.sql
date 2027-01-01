ALTER TABLE `chat_requests` ADD `message_id` text;--> statement-breakpoint
ALTER TABLE `controller_pending` DROP COLUMN `chat_request_id`;--> statement-breakpoint
ALTER TABLE `controller_turn_inputs` DROP COLUMN `chat_request_id`;