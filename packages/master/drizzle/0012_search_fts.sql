-- Global search (task 28): FTS5 indexes over tasks and inbox items, keyed by id like memories_fts (0011) and kept in
-- sync by triggers. JSON array columns (acceptance, labels, options) are indexed as their JSON text.
CREATE VIRTUAL TABLE `tasks_fts` USING fts5(
  `id` UNINDEXED, `key`, `title`, `description`, `acceptance`, `labels`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `tasks_fts`(`id`, `key`, `title`, `description`, `acceptance`, `labels`)
  SELECT `id`, `key`, `title`, `description`, `acceptance`, `labels` FROM `tasks`;
--> statement-breakpoint
CREATE TRIGGER `tasks_fts_ai` AFTER INSERT ON `tasks` BEGIN
  INSERT INTO `tasks_fts`(`id`, `key`, `title`, `description`, `acceptance`, `labels`)
    VALUES (new.`id`, new.`key`, new.`title`, new.`description`, new.`acceptance`, new.`labels`);
END;
--> statement-breakpoint
CREATE TRIGGER `tasks_fts_ad` AFTER DELETE ON `tasks` BEGIN
  DELETE FROM `tasks_fts` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `tasks_fts_au` AFTER UPDATE OF `key`, `title`, `description`, `acceptance`, `labels` ON `tasks` BEGIN
  DELETE FROM `tasks_fts` WHERE `id` = old.`id`;
  INSERT INTO `tasks_fts`(`id`, `key`, `title`, `description`, `acceptance`, `labels`)
    VALUES (new.`id`, new.`key`, new.`title`, new.`description`, new.`acceptance`, new.`labels`);
END;
--> statement-breakpoint
CREATE VIRTUAL TABLE `inbox_fts` USING fts5(
  `id` UNINDEXED, `title`, `context`, `options`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `inbox_fts`(`id`, `title`, `context`, `options`) SELECT `id`, `title`, `context`, `options` FROM `inbox_items`;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_ai` AFTER INSERT ON `inbox_items` BEGIN
  INSERT INTO `inbox_fts`(`id`, `title`, `context`, `options`) VALUES (new.`id`, new.`title`, new.`context`, new.`options`);
END;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_ad` AFTER DELETE ON `inbox_items` BEGIN
  DELETE FROM `inbox_fts` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_au` AFTER UPDATE OF `title`, `context`, `options` ON `inbox_items` BEGIN
  DELETE FROM `inbox_fts` WHERE `id` = old.`id`;
  INSERT INTO `inbox_fts`(`id`, `title`, `context`, `options`) VALUES (new.`id`, new.`title`, new.`context`, new.`options`);
END;
