-- VM-3179: git hosts are integrations only. The data migration VM-3179-git-hosts converts these records and drops the
-- table; until it ran nothing else reads them.
ALTER TABLE `git_providers` RENAME TO `legacy_git_providers`;
