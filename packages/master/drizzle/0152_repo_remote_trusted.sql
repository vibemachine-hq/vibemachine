ALTER TABLE `repos` ADD `remote_trusted` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing remotes (VM-2270): trusted where the owner is known to have set them, else until the owner sets them again.
UPDATE `repos` SET `remote_trusted` = 1 WHERE `provider_access` = 1
  OR `id` IN (SELECT json_extract(`data`, '$.repo.id') FROM `events` WHERE `actor` IN ('owner', 'system')
    AND (`type` = 'repo.created' OR (`type` = 'repo.updated'
      AND EXISTS (SELECT 1 FROM json_each(`events`.`data`, '$.fields') AS f WHERE f.value = 'remote'))))
  OR (`role` = 'workspace' AND `project_id` IN (SELECT `id` FROM `projects` WHERE json_extract(`created_by`, '$.kind') = 'owner'))
  OR (`id` NOT IN (SELECT json_extract(`data`, '$.repo.id') FROM `events` WHERE `type` = 'repo.created'
      AND json_extract(`data`, '$.repo.id') IS NOT NULL)
    AND EXISTS (SELECT 1 FROM `events` AS e, json_each(e.`data`, '$.repos') AS n WHERE e.`type` = 'project.created'
      AND e.`actor` IN ('owner', 'system') AND e.`project_id` = `repos`.`project_id` AND n.value = `repos`.`name`));
