ALTER TABLE `projects` ADD `created_by` text DEFAULT '{"kind":"owner","id":null}' NOT NULL;--> statement-breakpoint
UPDATE `projects` SET `created_by` = (
  SELECT CASE
    WHEN e.`actor` LIKE 'controller:_%' THEN json_object('kind', 'controller', 'id', substr(e.`actor`, 12))
    WHEN e.`actor` LIKE 'run:_%' THEN json_object('kind', 'run', 'id', substr(e.`actor`, 5))
  END
  FROM `events` e WHERE e.`project_id` = `projects`.`id` AND e.`type` = 'project.created'
    AND (e.`actor` LIKE 'controller:_%' OR e.`actor` LIKE 'run:_%') ORDER BY e.`seq` LIMIT 1
) WHERE EXISTS (
  SELECT 1 FROM `events` e WHERE e.`project_id` = `projects`.`id` AND e.`type` = 'project.created'
    AND (e.`actor` LIKE 'controller:_%' OR e.`actor` LIKE 'run:_%')
);
