-- Full-text search over memory entries (task 24, SPEC §4.10): an FTS5 index on title, body and tags keyed by the
-- memory id (not the implicit rowid, which VACUUM may renumber), kept in sync by triggers. unicode61 with diacritics
-- removed matches Latin and Cyrillic words case-insensitively.
CREATE VIRTUAL TABLE `memories_fts` USING fts5(
  `id` UNINDEXED, `title`, `body`, `tags`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
INSERT INTO `memories_fts`(`id`, `title`, `body`, `tags`) SELECT `id`, `title`, `body`, `tags` FROM `memories`;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ai` AFTER INSERT ON `memories` BEGIN
  INSERT INTO `memories_fts`(`id`, `title`, `body`, `tags`) VALUES (new.`id`, new.`title`, new.`body`, new.`tags`);
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_ad` AFTER DELETE ON `memories` BEGIN
  DELETE FROM `memories_fts` WHERE `id` = old.`id`;
END;
--> statement-breakpoint
CREATE TRIGGER `memories_fts_au` AFTER UPDATE OF `title`, `body`, `tags` ON `memories` BEGIN
  DELETE FROM `memories_fts` WHERE `id` = old.`id`;
  INSERT INTO `memories_fts`(`id`, `title`, `body`, `tags`) VALUES (new.`id`, new.`title`, new.`body`, new.`tags`);
END;
