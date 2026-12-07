-- VM-991 (SPEC §17.45.8): environments and deployments are replaced by pipelines. src/db/migration-guards.ts refuses
-- this migration while any environment, deployment, deploy/script automation, deploy schedule, environment-scoped
-- secret or custom template with environments exists.
DROP TABLE `deployments`;--> statement-breakpoint
DROP TABLE `environments`;--> statement-breakpoint
DELETE FROM `entity_history` WHERE `entity` = 'environment';--> statement-breakpoint
ALTER TABLE `secrets` DROP COLUMN `environment_ids`;
