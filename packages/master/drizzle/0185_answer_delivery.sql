ALTER TABLE `chat_requests` ADD `delivery` text;--> statement-breakpoint
ALTER TABLE `chat_requests` ADD `delivered_at` text;--> statement-breakpoint
ALTER TABLE `chat_requests` ADD `read_at` text;--> statement-breakpoint
ALTER TABLE `controller_pending` ADD `chat_request_id` text;--> statement-breakpoint
ALTER TABLE `controller_turn_inputs` ADD `chat_request_id` text;