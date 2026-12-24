UPDATE `tasks` SET `run_wait` = NULL WHERE `status` != 'ready' AND `run_wait` IS NOT NULL;
