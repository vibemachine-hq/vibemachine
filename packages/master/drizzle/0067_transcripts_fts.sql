-- Transcript search (task VM-9, SPEC §4.11): the text parts of run transcripts (assistant text, owner messages), one
-- FTS5 row per transcript entry, keyed by run id and seq. Transcripts live in files, so rows are written by the
-- master on ingest; `transcript_index` records how far each run is indexed (the gc job backfills older runs). Rows go
-- with their run (trigger) and when retention deletes the transcript.
CREATE VIRTUAL TABLE `transcripts_fts` USING fts5(
  `run_id` UNINDEXED, `seq` UNINDEXED, `text`,
  tokenize='unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TABLE `transcript_index` (
  `run_id` text PRIMARY KEY NOT NULL,
  `seq` integer NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER `runs_transcript_index_ad` AFTER DELETE ON `runs` BEGIN
  DELETE FROM `transcripts_fts` WHERE `run_id` = old.`id`;
  DELETE FROM `transcript_index` WHERE `run_id` = old.`id`;
END;
