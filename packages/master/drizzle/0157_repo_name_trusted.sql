ALTER TABLE `repos` ADD `name_trusted` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- Existing names (VM-2272): the last add or rename the activity log knows decides; without one, a repo of a project the
-- owner created whose remote the owner stands behind. The rest wait until the owner sets the name again.
UPDATE `repos` SET `name_trusted` = 1 WHERE COALESCE(
  (SELECT e.`actor` IN ('owner', 'system') FROM `events` AS e WHERE json_extract(e.`data`, '$.repo.id') = `repos`.`id`
    AND (e.`type` = 'repo.created' OR (e.`type` = 'repo.updated'
      AND EXISTS (SELECT 1 FROM json_each(e.`data`, '$.fields') AS f WHERE f.value = 'name')))
    ORDER BY e.`ts` DESC, e.`id` DESC LIMIT 1),
  `remote_trusted` = 1
    AND `project_id` IN (SELECT `id` FROM `projects` WHERE json_extract(`created_by`, '$.kind') = 'owner'));
