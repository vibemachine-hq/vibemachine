# Publishing a repo through a GitHub mirror

VibeMachine can keep a public copy of a repo on GitHub (or GitLab, Codeberg, another Gitea) while your own git
server stays the primary remote. The copy is a **push-only mirror** (SPEC §17.33): VibeMachine pushes the repo's
`merge_to` branch there after its merges. It never fetches from the mirror, never forces a push and never reads the
mirror's issues, pull requests or discussions.

## 1. Create the GitHub repo

- Create an empty repo (no README, licence or `.gitignore`, so the first push is a fast-forward) and set its default
  branch to `main` (or whatever the repo's `merge_to` is).
- Turn on Issues and Discussions if you want feedback there. VibeMachine does not read them: they are for people.
  Leave the project's `issue_sync` off for this repo. It only works for a repo hosted by the project's git
  provider, never for a mirror.

## 2. Create a token that can only push this repo

On GitHub: *Settings → Developer settings → Fine-grained personal access tokens → Generate new token*.

- Resource owner: the account or organisation that owns the repo (an organisation may have to approve the token).
- Repository access: **Only select repositories**, just this repo.
- Repository permissions: **Contents: Read and write**. Metadata (read) is added automatically. Nothing else.
- Choose an expiry you will remember. When the token expires the mirror push fails and raises a health item (§5).

## 3. Store the token in VibeMachine

Store the token as a **global** secret: give it no `--projects`. Project-scoped secrets become environment
variables of runs, and agents must never see a token that can publish:

```sh
vibem secret set GITHUB_MIRROR_TOKEN        # paste the token on stdin
```

A bare token is enough (VibeMachine sends it with the username `git`; GitHub accepts any username with a token).
`user:token` works too. Never put the token in the mirror URL: the URL is stored and shown in plain text, and
VibeMachine refuses URLs with a password.

## 4. Add the mirror to the repo

```sh
vibem repo set code --mirror github=https://github.com/<owner>/<repo>.git,credential=GITHUB_MIRROR_TOKEN,auto
vibem repo push-mirror code github          # first push: the whole history of merge_to
```

`--mirror` replaces the repo's mirror list (repeat it for several mirrors; `--no-mirrors` removes them). Only the
owner can change mirrors. The project's Repos page shows and edits them too.

With `auto`, every merge VibeMachine makes into `merge_to` queues a push:

- If `push_public` is in the project's `gates` (the default), each push waits for an approval item in the inbox,
  "Push <repo> <branch> to mirror <name>". There is one open item per mirror and branch, and approving it pushes the
  branch as it is at that moment.
- Remove `push_public` from the project's `gates` setting (project settings) to push straight after every merge.

Each push fetches the branch from the primary remote into `<data>/mirror-cache/` on the master and pushes it to the
mirror without force. The `repo.mirrored` event in Activity records the pushed commit.

## 5. When a push fails

The `mirror_push` job error says which step failed (fetch from the primary remote, or push to the mirror) and keeps
git's message, with a hint for the usual causes:

| Message | Cause and fix |
| --- | --- |
| `Authentication failed`, `could not read Username`, 401 | The token was refused: it expired, was revoked or the secret is wrong. Store a new one under the same secret name. |
| `Permission … denied`, 403 | The token cannot write to this repo: select the repo and give it Contents: read and write. |
| `[rejected] … (fetch first)`, non-fast-forward | Someone pushed to the mirror. VibeMachine never forces: make the mirror branch an ancestor of yours again, or reset it to yours by hand. |
| `GH006`, `GH013` rule violations, `protected branch` | A branch protection rule or ruleset blocks the token: add its owner to the rule's bypass list. |
| `GITHUB PUSH PROTECTION`, `Push cannot contain secrets` | GitHub found something that looks like a secret. Remove a real one from the history. A fake test value can be allowed with the unblock link in the message (then push again), and the fixture changed to an obviously fake format. |

A push that fails for good (two attempts) raises a **health** item in the inbox at once, with the error and the
retry command. The item resolves itself on the mirror's next successful push.

## 6. Keep the mirror push-only

On GitHub, protect the mirrored branch so that only the mirror token can update it. Add a ruleset on `main`:
*Restrict updates*, *Restrict deletions*, *Block force pushes*, with the token's owner (or the organisation admin
role) as the only bypass. Contributors then send pull requests on GitHub. Bringing a change into the primary repo is
a human decision: VibeMachine does not merge anything from the mirror.

## Before the first public push

- Scan the **whole history** of the branch, not just the tree: the mirror gets every commit reachable from it. A
  personal name or email, an internal address or a real secret in an old commit is published too. Rewrite the history
  first if needed (`git filter-repo`), on the primary remote.
- GitHub push protection checks the pushed commits for token-shaped values. Write test fixtures so they do not look
  like real provider tokens (`fake-github-token-for-tests`), or build them at runtime. The gate's secret scan
  (`scripts/secret-scan.mjs`) flags token-shaped literals in the tree.
