-- Search rows by key (task VM-3103): `id` is an unindexed column of the FTS5 tables, so the triggers of 0012 read the
-- whole search table on every edit. `tasks_fts_ids` / `inbox_fts_ids` give each id the rowid of its search row: an
-- explicit integer key, which VACUUM never renumbers (it may renumber the implicit rowid of `tasks`). FTS5 keeps its
-- own rowids too. The search tables are filled anew, so both sides agree.
DROP TRIGGER `tasks_fts_ai`;
--> statement-breakpoint
DROP TRIGGER `tasks_fts_ad`;
--> statement-breakpoint
DROP TRIGGER `tasks_fts_au`;
--> statement-breakpoint
DROP TABLE `tasks_fts`;
--> statement-breakpoint
CREATE TABLE `tasks_fts_ids` (
  `fts_rowid` integer PRIMARY KEY NOT NULL,
  `id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `tasks_fts_ids`(`id`) SELECT `id` FROM `tasks` ORDER BY `id`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `tasks_fts` USING fts5(
  `id` UNINDEXED, `key`, `title`, `description`, `acceptance`, `labels`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `tasks_fts`(`rowid`, `id`, `key`, `title`, `description`, `acceptance`, `labels`)
  SELECT m.`fts_rowid`, t.`id`, t.`key`, t.`title`, t.`description`, t.`acceptance`, t.`labels`
  FROM `tasks_fts_ids` m JOIN `tasks` t ON t.`id` = m.`id` ORDER BY m.`fts_rowid`;
--> statement-breakpoint
-- The deletes first: REPLACE removes the old row without firing the delete trigger.
CREATE TRIGGER `tasks_fts_ai` AFTER INSERT ON `tasks` BEGIN
  DELETE FROM `tasks_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `tasks_fts_ids` WHERE `id` = new.`id`);
  DELETE FROM `tasks_fts_ids` WHERE `id` = new.`id`;
  INSERT INTO `tasks_fts_ids`(`id`) VALUES (new.`id`);
  INSERT INTO `tasks_fts`(`rowid`, `id`, `key`, `title`, `description`, `acceptance`, `labels`)
    VALUES ((SELECT `fts_rowid` FROM `tasks_fts_ids` WHERE `id` = new.`id`),
            new.`id`, new.`key`, new.`title`, new.`description`, new.`acceptance`, new.`labels`);
END;
--> statement-breakpoint
CREATE TRIGGER `tasks_fts_ad` AFTER DELETE ON `tasks` BEGIN
  DELETE FROM `tasks_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `tasks_fts_ids` WHERE `id` = old.`id`);
  DELETE FROM `tasks_fts_ids` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `tasks_fts_au` AFTER UPDATE OF `key`, `title`, `description`, `acceptance`, `labels` ON `tasks` BEGIN
  UPDATE `tasks_fts` SET `key` = new.`key`, `title` = new.`title`, `description` = new.`description`,
    `acceptance` = new.`acceptance`, `labels` = new.`labels`
    WHERE `rowid` = (SELECT `fts_rowid` FROM `tasks_fts_ids` WHERE `id` = old.`id`);
END;
--> statement-breakpoint
DROP TRIGGER `inbox_fts_ai`;
--> statement-breakpoint
DROP TRIGGER `inbox_fts_ad`;
--> statement-breakpoint
DROP TRIGGER `inbox_fts_au`;
--> statement-breakpoint
DROP TABLE `inbox_fts`;
--> statement-breakpoint
CREATE TABLE `inbox_fts_ids` (
  `fts_rowid` integer PRIMARY KEY NOT NULL,
  `id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `inbox_fts_ids`(`id`) SELECT `id` FROM `inbox_items` ORDER BY `id`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `inbox_fts` USING fts5(
  `id` UNINDEXED, `title`, `context`, `options`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `inbox_fts`(`rowid`, `id`, `title`, `context`, `options`)
  SELECT m.`fts_rowid`, i.`id`, i.`title`, i.`context`, i.`options`
  FROM `inbox_fts_ids` m JOIN `inbox_items` i ON i.`id` = m.`id` ORDER BY m.`fts_rowid`;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_ai` AFTER INSERT ON `inbox_items` BEGIN
  DELETE FROM `inbox_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `inbox_fts_ids` WHERE `id` = new.`id`);
  DELETE FROM `inbox_fts_ids` WHERE `id` = new.`id`;
  INSERT INTO `inbox_fts_ids`(`id`) VALUES (new.`id`);
  INSERT INTO `inbox_fts`(`rowid`, `id`, `title`, `context`, `options`)
    VALUES ((SELECT `fts_rowid` FROM `inbox_fts_ids` WHERE `id` = new.`id`),
            new.`id`, new.`title`, new.`context`, new.`options`);
END;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_ad` AFTER DELETE ON `inbox_items` BEGIN
  DELETE FROM `inbox_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `inbox_fts_ids` WHERE `id` = old.`id`);
  DELETE FROM `inbox_fts_ids` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `inbox_fts_au` AFTER UPDATE OF `title`, `context`, `options` ON `inbox_items` BEGIN
  UPDATE `inbox_fts` SET `title` = new.`title`, `context` = new.`context`, `options` = new.`options`
    WHERE `rowid` = (SELECT `fts_rowid` FROM `inbox_fts_ids` WHERE `id` = old.`id`);
END;
