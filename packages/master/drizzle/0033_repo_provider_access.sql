ALTER TABLE `repos` ADD `provider_access` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `repos` SET `provider_access` = 1 WHERE `id` NOT IN (SELECT json_extract(`data`, '$.repo.id') FROM `events` WHERE `type` = 'repo.created' AND `actor` LIKE 'controller:%' AND json_extract(`data`, '$.repo.id') IS NOT NULL);
