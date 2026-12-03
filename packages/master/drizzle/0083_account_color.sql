ALTER TABLE `accounts` ADD `color` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Backfill (task VM-348): existing accounts take palette indices 0, 1, 2, … in creation order (ULID order); beyond 64
-- accounts the indices repeat.
UPDATE `accounts` SET `color` = (SELECT count(*) FROM `accounts` AS `a2` WHERE `a2`.`id` < `accounts`.`id`) % 64;
