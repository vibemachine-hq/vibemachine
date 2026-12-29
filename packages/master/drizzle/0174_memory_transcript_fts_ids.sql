-- Search rows of memory entries and transcripts by key (task VM-3104), like 0172 for tasks and inbox items: `id` and
-- `run_id` are unindexed columns of the FTS5 tables, so an edit or delete read the whole search table.
DROP TRIGGER `memories_fts_ai`;
--> statement-breakpoint
DROP TRIGGER `memories_fts_ad`;
--> statement-breakpoint
DROP TRIGGER `memories_fts_au`;
--> statement-breakpoint
DROP TABLE `memories_fts`;
--> statement-breakpoint
CREATE TABLE `memories_fts_ids` (
  `fts_rowid` integer PRIMARY KEY NOT NULL,
  `id` text NOT NULL UNIQUE
);
--> statement-breakpoint
INSERT INTO `memories_fts_ids`(`id`) SELECT `id` FROM `memories` ORDER BY `id`;
--> statement-breakpoint
CREATE VIRTUAL TABLE `memories_fts` USING fts5(
  `id` UNINDEXED, `title`, `body`, `tags`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `memories_fts`(`rowid`, `id`, `title`, `body`, `tags`)
  SELECT i.`fts_rowid`, m.`id`, m.`title`, m.`body`, m.`tags`
  FROM `memories_fts_ids` i JOIN `memories` m ON m.`id` = i.`id` ORDER BY i.`fts_rowid`;
--> statement-breakpoint
-- The deletes first: REPLACE removes the old row without firing the delete trigger.
CREATE TRIGGER `memories_fts_ai` AFTER INSERT ON `memories` BEGIN
  DELETE FROM `memories_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `memories_fts_ids` WHERE `id` = new.`id`);
  DELETE FROM `memories_fts_ids` WHERE `id` = new.`id`;
  INSERT INTO `memories_fts_ids`(`id`) VALUES (new.`id`);
  INSERT INTO `memories_fts`(`rowid`, `id`, `title`, `body`, `tags`)
    VALUES ((SELECT `fts_rowid` FROM `memories_fts_ids` WHERE `id` = new.`id`),
            new.`id`, new.`title`, new.`body`, new.`tags`);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ad` AFTER DELETE ON `memories` BEGIN
  DELETE FROM `memories_fts` WHERE `rowid` = (SELECT `fts_rowid` FROM `memories_fts_ids` WHERE `id` = old.`id`);
  DELETE FROM `memories_fts_ids` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_au` AFTER UPDATE OF `title`, `body`, `tags` ON `memories` BEGIN
  UPDATE `memories_fts` SET `title` = new.`title`, `body` = new.`body`, `tags` = new.`tags`
    WHERE `rowid` = (SELECT `fts_rowid` FROM `memories_fts_ids` WHERE `id` = old.`id`);
END;
--> statement-breakpoint
-- The transcript index stays as it is (it can be large, and FTS5 keeps its rowids through a VACUUM). A run has many rows
-- in it. An FTS5 table takes no triggers, so the map follows `transcript_index`, which the master writes after the rows
-- in one transaction: the new rows are those above the highest mapped rowid. An older master, back after a failed
-- update, keeps the map right too.
CREATE TABLE `transcripts_fts_ids` (
  `fts_rowid` integer PRIMARY KEY NOT NULL,
  `run_id` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `transcripts_fts_ids`(`fts_rowid`, `run_id`) SELECT `rowid`, `run_id` FROM `transcripts_fts` ORDER BY `rowid`;
--> statement-breakpoint
CREATE INDEX `transcripts_fts_ids_run_idx` ON `transcripts_fts_ids` (`run_id`);
--> statement-breakpoint
CREATE TRIGGER `transcript_index_ai` AFTER INSERT ON `transcript_index` BEGIN
  INSERT INTO `transcripts_fts_ids`(`fts_rowid`, `run_id`) SELECT `rowid`, `run_id` FROM `transcripts_fts`
    WHERE `rowid` > (SELECT coalesce(max(`fts_rowid`), 0) FROM `transcripts_fts_ids`);
END;
--> statement-breakpoint
CREATE TRIGGER `transcript_index_au` AFTER UPDATE OF `seq` ON `transcript_index` BEGIN
  INSERT INTO `transcripts_fts_ids`(`fts_rowid`, `run_id`) SELECT `rowid`, `run_id` FROM `transcripts_fts`
    WHERE `rowid` > (SELECT coalesce(max(`fts_rowid`), 0) FROM `transcripts_fts_ids`);
END;
--> statement-breakpoint
CREATE TRIGGER `transcript_index_ad` AFTER DELETE ON `transcript_index` BEGIN
  DELETE FROM `transcripts_fts`
    WHERE `rowid` IN (SELECT `fts_rowid` FROM `transcripts_fts_ids` WHERE `run_id` = old.`run_id`);
  DELETE FROM `transcripts_fts_ids` WHERE `run_id` = old.`run_id`;
END;
--> statement-breakpoint
DROP TRIGGER `runs_transcript_index_ad`;
--> statement-breakpoint
CREATE TRIGGER `runs_transcript_index_ad` AFTER DELETE ON `runs` BEGIN
  DELETE FROM `transcript_index` WHERE `run_id` = old.`id`;
END;
