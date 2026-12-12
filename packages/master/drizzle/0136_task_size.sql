ALTER TABLE `tasks` ADD `size` text DEFAULT 'M' NOT NULL;--> statement-breakpoint
UPDATE `tasks` SET `size` = 'S' WHERE EXISTS (SELECT 1 FROM json_each(`tasks`.`labels`) WHERE json_each.value = 'small');
