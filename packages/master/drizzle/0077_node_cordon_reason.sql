ALTER TABLE `nodes` ADD `cordon_reason` text;--> statement-breakpoint
-- Before task VM-450 the master cordoned nodes only for a protocol mismatch or for an update (which lifts its own
-- cordon): existing cordons count as protocol mismatches, so a compatible hello lifts them.
UPDATE `nodes` SET `cordon_reason` = 'protocol_mismatch' WHERE `status` = 'cordoned';