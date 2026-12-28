ALTER TABLE `mcp_checks` ADD `checkable` integer DEFAULT true NOT NULL;
--> statement-breakpoint
-- Failures of project-only servers without a node install ran in the plain run image: they prove nothing (VM-3083).
UPDATE `mcp_checks` SET `checkable` = 0 WHERE `ok` = 0 AND `name` IN (
	SELECT `name` FROM `mcp_catalog` WHERE `scope` = 'project' AND `transport` = 'stdio'
		AND coalesce(json_extract(`install`, '$.kind'), 'preinstalled') = 'preinstalled'
);
