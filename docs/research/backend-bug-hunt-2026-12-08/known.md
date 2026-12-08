# Already found in wave 1 (do not report again)

- runMigrations applies migrations inside one transaction with foreign keys on: a table-rebuild migration's PRAGMA foreign_keys=OFF is ignored and DROP TABLE cascade-deletes / nulls child rows
- Owner confirmations stay 'pending' for ever when their card is resolved/dismissed or expires unanswered; the controller's wait times out and it never learns the outcome
- Push secret scan misses a secret added to a file the upstream already has: thin-pack deltas are scanned only by their inserted bytes, so a private key filled into an existing template is accepted
- Pipeline step log stores the first part of a secret: an ignored $VIBEM_OUTPUT line is cut to 80 characters before redaction, so the cut value is no longer recognised
- A redelivered git webhook (same delivery id) publishes repo.tagged / repo.pushed again, so tag- and merge-triggered pipelines deploy twice
- OOM retry counts the killed run's own memory request as taken, so the retry is refused on a node that has room ('pi has 4096 MB free for 6144 MB')
- OOM-killed research runs are never retried: planOomRetry accepts only dev/test/merge
- A run stopped while its dispatch is in flight comes back to life: NodeRunDispatcher.start writes 'starting' without checking the status and sends the run to the node
- A run left 'queued' by a master restart is never recovered: it holds a max_parallel_runs slot, its project shows running and its task stays in progress for ever
- A cordoned node that goes away is never marked unreachable, so its runs are never lost and stay 'running' for ever
- Chat requests: overlapping answers, answer + dismiss, or dismiss during an owner_action apply all go through — the session gets two messages for one request and an applied action ends 'cancelled'
- Two overlapping answers to a secret request leave the losing value in the vault: the request records answer one, the vault holds answer two (a generated key pair no longer matches the public key the session got)
- Two overlapping Retry clicks on a failed progress card start two runs for the same task; the card follows only one
- GET /usage/accounts reports an elapsed 5-hour window's cost as used_usd ('0 % · $42 via VibeMachine'), unlike the Accounts page and Dashboard which show 0

Also known/open: VM-1163 (usage counter wiped at re-cut), VM-1265 (pending requests of a lost controller session), VM-1229 (typecheck broken on main).
