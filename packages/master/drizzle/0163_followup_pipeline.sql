ALTER TABLE `followups` ADD `pipeline_id` text;--> statement-breakpoint
UPDATE `followups` SET `pipeline_id` = (SELECT `p`.`id` FROM `pipelines` `p` WHERE `p`.`project_id` = `followups`.`project_id` AND `p`.`name` = `followups`.`env`) WHERE `kind` = 'deployed' AND `env` IS NOT NULL AND `status` = 'waiting';
