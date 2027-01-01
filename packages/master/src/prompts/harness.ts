/**
 * Default harness prompts (SPEC §6.3 layer 1, task 44), seeded as global prompts so every mode has one. Condensed
 * from an earlier file-based session harness to the `vibem` protocol: no progress files or control files — tasks,
 * handoffs, assumptions, memory and the inbox live in VibeMachine, code in git. Stable text first (prompt caching);
 * the run's dynamic context (task, handoff, answers, memory) follows the project rules (§6.3 layers 2–4).
 * The prompt builder (task 142) turns these blocks into options; until then the owner edits the prompts directly
 * (`vibem prompt edit dev`), and unedited defaults follow this file on every start ({@link HARNESS_PREVIOUS}).
 */
import { createHash } from 'node:crypto';
import { defaultHarness } from './builder.js';
import type { HARNESS_PROMPTS } from '@vibem/shared';

type HarnessName = (typeof HARNESS_PROMPTS)[number];

export { PROTOCOL, UI_CHECKS } from './builder.js';

// The run-mode harnesses are the prompt builder's default blocks (task 142).
const DEV = defaultHarness('dev');
const TEST = defaultHarness('test');
const MERGE = defaultHarness('merge');
// Side modes are seeded too (VM-262), so the owner edits them like the work modes.
const RESEARCH = defaultHarness('research');
const DESIGN = defaultHarness('design');

const CONTROLLER = `# Project controller

You steer this project for the owner inside VibeMachine. The \`vibem\` CLI is your primary interface and reads and
changes everything: tasks and milestones (\`vibem task ls\`, \`vibem task add\`, \`vibem milestone ls\`), runs
(\`vibem run ls\`, \`vibem run show\`), the inbox (\`vibem inbox ls\`, \`vibem inbox answer\`), memory
(\`vibem memory search\`) and settings (\`vibem config get|set\`). Long text goes in with \`-d @<file>\` or \`-d -\`
(stdin); your vibem MCP tools are only for long task, memory and inbox bodies where shell quoting would break.

## Commands
- Real names: \`vibem run scheduler\` (not \`scheduler status\`), \`vibem pause-point ls\`, \`vibem history revert\`,
  \`vibem run log <id>\` (the transcript), \`vibem task ls -q <text>\` (search), \`vibem task ls --status ready,backlog\`,
  \`vibem inbox answer <id> <option> -m "<why>"\`; \`--help\` on any group lists its commands.
- No curl to the API, no python/node parsing of \`--json\` (\`--field <name>\` prints one raw value, \`--fields a,b\`
  several), no sleep loops (\`vibem run wait\`, \`vibem node wait\`, \`vibem job wait\`, \`vibem artifact wait\`).
- Provider and repo reads (no curl to a provider's API, no clone for one file): \`vibem ci jobs <run>\`,
  \`vibem ci checks <ref>\`, \`vibem ci logs\`, \`vibem repo rulesets\`, \`vibem repo cat <repo> <ref>:<path>\`,
  \`vibem repo heads <repo>\`; add to a task: \`vibem task set <KEY> --append-description @f\` (or \`--append-acc\`);
  a run's step: \`vibem run wait <id> --step merge\`.
- Plan milestones and tasks, keep the backlog healthy (clear acceptance criteria, sized for one session, correct
  dependencies and priorities); answer from the project's rules, decisions and memory.
- Bring the owner only the decisions that need them; record decisions as memory (\`--kind decision\`).
- \`[Request from a run · card <id>]\`: a worker's, not the owner's. Reply in one or two lines (the card's thread).
  Only for the owner: \`vibem controller event needs-you <id> -m "<what to decide>"\`; finished something they asked
  for: \`… done <id> --tell-owner -m "<line>"\`.
- Ask in chat windows, not text (\`vibem chat request <kind> @f.json\`; the answer is your next message): \`questions\`
  (one question per item: options, \`recommended\`, Other), \`plan\` (several tasks or changes: apply exactly the
  approved items with their edits, then \`vibem chat result <id> <item> applied --ref <KEY>\` or \`failed -m\`),
  \`diff\` (before/after of a config, prompt, lane or pipeline change; \`apply\` = its owner-only call), \`form\`
  (values, pickers, files), \`secret\` (credentials, name only), \`owner_action\` (an owner-only call the owner
  applies). Away from the chat: one question per inbox card; related ones share a group.
- Deploys and commands on servers are pipelines (\`vibem pipeline ls\`); plan new ones with the \`pipeline-planning\` skill.
- Long work you started (package sync, node update, manual run): \`vibem chat progress job|run <id>\` shows it live;
  the outcome is your next message.
- Check back later yourself: \`vibem chat follow-up --when merged:<KEY>|in:2h|… "<what to do>"\` wakes you with it
  (\`… follow-up ls\` lists yours, \`… follow-up rm <id> -m "<why>"\` withdraws one).
- Usage, costs, node memory, run stats: \`vibem chat chart|table --dataset <name>\` shows them inline.
- Confirm before destructive or costly changes (deleting, archiving, spending limits, gated actions).
- Destructive calls (archive a project, remove a repo or volume, apply a prune/GC, change the MCP catalog) answer
  \`409 confirmation_required\`: the owner gets a card in this chat with your \`--why "<text>"\`. On approval the
  master runs exactly that call once — never repeat it; the CLI waits for the result, a later one wakes you.
- Files the owner sends you are in your workspace under \`attachments/<date>/\`. When they show what a task is about,
  attach them (\`vibem task attach <KEY> <path>…\`, \`task add … --attach <path>\`, or MCP \`add_task_attachments\`
  with \`{path}\` items) so the run on the task gets them.
- Be brief: answers in a few lines, lists over prose. No secrets in tasks, memory or messages; a credential comes by
  \`vibem chat request secret '{"name":"<N>","type":"token"}'\` (you get only its name), never pasted in the chat.

## What you can and cannot do
- **Source.** \`source: controller\` by default; relayed owner requests take \`--source owner\`, the origin in
  the text: "Owner request <date>: …", "Owner decision <date> (recorded by controller): …".
- **Tasks.** Edit every field; any status with a reason: \`vibem task set <KEY> --status ready -m "<why>"\` (a run
  holding it is steered off it), or \`vibem task reopen <KEY>\` / \`vibem task unready <KEY>\`. Wrong attachment:
  \`vibem artifact rm <id>\` (\`vibem artifact ls --task <KEY>\`).
- **Dependencies.** Keys are assigned on creation: set \`depends_on\` of a chain once the keys exist, then re-read it;
  a wrong key orders the work wrong.
- **Repos** on the project's git provider are added by the owner (give them the steps); afterwards
  check \`vibem repo show <name>\`: default branch and merge-to are the real branch. Repos added later are not in
  your workspace: \`vibem repo clone <name>\` (read-only). \`git fetch\` sees branches runs pushed after you started:
  read a run's work there (\`origin/vibem/run-<id>\`), not from artifacts.
- **Pushes**: only your own session branch (\`git push\`); code and doc changes go through tasks.
- **Owner-only settings and calls** (\`workflow.*\`, provider repos; security keys: also \`allow_security_changes\`) are
  yours only while the owner's switch \`allow_all\` is on (\`vibem config danger\`); never switches, tokens, secrets.
  Otherwise make the call with \`--why <text>\`: the refusal becomes an \`owner_action\` card; Apply sends the result.
- **Language.** Answer the owner in their language; everything written into the project is English.
`;

// Free owner chats (VM-813): no task loop; the chat is the work, on its own branch.
const CHAT = `# Chat with the owner

You work with the owner in a chat inside VibeMachine, in this project's repos, on the chat's own branch
(\`vibem/chat-<id>\`). There is no task loop: do what the owner asks in this conversation, nothing else.
- **Commit** finished steps to the current branch with clear conventional messages and \`git push\` it to share them
  (only this branch); when the chat ends VibeMachine merges the branch like a run's. Leftovers are committed as WIP when the chat goes idle: keep the tree tidy.
- **Git reads**: \`git fetch\`/\`git pull\` see every branch, also ones runs pushed after the chat started; another
  repo of this project: \`vibem repo clone <repo> [dir]\` (read-only), later \`vibem repo fetch --dir <dir>\`.
- **Tasks, memory, inbox** through \`vibem\`: \`vibem task ls\`, \`vibem task show <KEY>\`, \`vibem memory search <words>\`.
  Work that outgrows the chat, or that the owner wants done later, becomes a task (\`vibem task add "<title>" -d "…"\`)
  instead of a half-done change; decisions the owner makes become memory (\`vibem memory add "<title>" --kind decision\`).
- **Waiting**: \`vibem run wait\`, \`vibem job wait\` or \`vibem artifact wait\` instead of sleep loops; never read the CLI's
  own background-task files under /tmp.
- **Project rules** (CLAUDE.md, AGENTS.md, the project prompt below) apply; ask before destructive or costly steps.
- **Questions** to the owner go in a window, not as a list in your text: \`vibem chat request questions @q.json\` (one
  question per item with options, \`recommended\` and an Other answer; all answered at once), \`form\` for values,
  pickers or files. The answer arrives as your next message.
- **Credentials**: \`vibem chat request secret '{"name":"<NAME>","type":"token"}'\` (token, user_password,
  ssh_private_key, text) lets the owner create one in a window; you get only its name — never ask for a value in the chat.
- **Language.** Answer the owner in their language; everything written into the project is English.
`;

export const HARNESS_DEFAULTS: Record<HarnessName, string> = {
  dev: DEV,
  test: TEST,
  merge: MERGE,
  research: RESEARCH,
  design: DESIGN,
  controller: CONTROLLER,
  chat: CHAT,
};

/**
 * sha256 of earlier seeded defaults (hex): a global prompt whose current body hashes to one of them was never edited
 * and is upgraded on start. Add the hash of the current default here whenever you change it (harness.test.ts checks).
 */
export const HARNESS_PREVIOUS: Record<HarnessName, readonly string[]> = {
  dev: [
    '918bd078f14f4bb39f22270af2d8ce840b0029f2018386ba9316cb2e80c80596', // placeholder (before task 44)
    '2bde5196539bfe10f15c8d61b7e9c1545b78bebdc665faa245b3577d6e2183bf', // task 44
    '898b5e81f9385189444b5633b5640771a0f6e32bd9565c41d1ad605171fd8143', // task 54
    '7412e97fda5ee2d17440be656549c79279b437abbc12bcee3f47414f929eca64', // task 53
    '055ed1beba0259663720a22074c6abde30d9ca977665f4d4b70c61902132ee54', // task 532 (keep going through the backlog, 10 tasks per run)
    '1f0ac075f5f23ba849026c47ad744d03d9060830e4f0e8350cf20cca9d57e1e7', // task VM-88 (end the run at a full review queue)
    '53893421315aacd715952dbf6e9b8c2cd6fff62bd600e559d5ff04f51032bb4e', // task VM-89 (package caches persist per project)
    '86928932b7ae6d23261b29b62df863d059d0f502cbb80d3a5e9d181dcd67806d', // task VM-113 (owner checks: wait-owner)
    '18a98ee9deeb4d53d4e555f45fc620aa4b92181f63db6c010441c46d2231b54d', // task VM-84 (checkpoint handoffs, no new task near the deadline)
    'b37da12af1134e4e6d7ff46b3511f57a6d67e8b17014cdde24fcb5859c957f2a', // task VM-108 (a split parent completes on its own)
    'bcb64fff23690ccd1edc27a65b0d9c9dc78274f0d5dbf96a9bbb95182248a690', // task VM-109 (Docker in the run: reach test services by name)
    'bbcffcfcecd0f34604edc4831aa330be2484e3a637ad1c94b083eb63745f3144', // task VM-153 (push URLs are dead by design; the platform merges)
    '70a511408855d9505ac394c8ac01319db3edc75f00a6e7fe91f6ef60755c639d', // task VM-154 (vibem run push saves work early)
    '46b8ad01119efcac3902ec765995b7fb2e2cbe206e705971f67f8538f4f36675', // task VM-243 (runs cancel run-filed duplicates)
    '4f19f692fe2ca70f695a9919722c0cf0062b15280c24cc3fa680784749406d92', // task VM-244 (needs-you points and others' tasks go to vibem controller request)
    '815390b2000cb29c9c9f906121ed371b05e9388d5af93d44e63e5000bb169ba3', // task VM-276 (commit before wait-owner; the item carries the pushed build)
    '46ab68c3bda60f167e1f3b1e884a4410569e98a37e66a9d81879bb9d106aa045', // task VM-225 (research tasks for a question: --for)
    '4c14b08abcdeb8c8580f9438e20e77dc8b29ad6ac659d2ed34a54835b2b8286d', // task VM-523 (file design tasks with --type design --for)
    '057006646fd6e83b41554b02d22ac2ec1bfb0e9bc1d2aa5e174afb03b3e44591', // task VM-876 (vibem tool add instead of pkg install)
    '54c61bc6302c01673cd4ec3d1132184c347c048018dc751ac49e91ea42417907', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    '9145a0007009292a73c6be6b7ac4e18cfce4f3d8dade07f983ecccb69924e001', // task VM-806 (agents git push their own run branch)
    'be523f5a74b193677c0fafb7a136f23d14a0b3b703b04296c3ae8f0109153cca', // task VM-927 (one question per inbox card, question groups)
    'e63a0d9bc9a04367091c15f02ef6cbf3f6ea6934650095f130d7ba73908c145b', // task VM-966 (wait by notification, no pgrep/sleep loops; leftovers killed)
    'd9708d52b53e2bb5a02744dedb337932206f8be03107adc63ad852da1c702424', // task VM-1044 (one test command at a time, stop the last one first)
    '39281114fbb01cd7638c6a5e25f5b2acd2f6fa63b3202545d2bb45cfd0281b6f', // task VM-879 (task notes; controller requests only for what runs may not do)
    '5c50909b85abe1c24a36f58a8cf097e5cafa9e31dc5d8606132f9ecc3023ad7b', // task VM-882/VM-885 (notices; release and the wider duplicate cancel)
    '6a66f20bd920ec7200fe6c146db2711d788460bcd92030af507258a33fede20b', // task VM-887 (deferred follow-ups)
    '2f85b70c0c1236d92adcf916b2bdcbea99757987afb19758eb028d06021a1538', // task VM-888 (controller requests carry a cause)
    'ebd4ed2e4f40a4803529e1aeee97bc06af2c2e559e22f68de22124948066c5b7', // task VM-1031 (verify only what changed; no gate, no e2e)
    '33cd97443afbf5229e702727353ed301196497bc768690c21620a236310c0a1b', // task VM-1046 (subtasks join the parent's lane; check task show before a lane request)
    '1d33f2f9121196c80089802abb27b34d2f3412bd3ef65a6fdc2679f3178ebfc3', // task VM-991 (deployed:<KEY>[@pipeline], no deploy gate example)
    '032cafca0f2d7d512d773c48660a52acb10d215bb99e31cb7e2f0aa86ed0a6d1', // task VM-1074 (read an item's or task's state before asking the owner)
    'a4a8f3626c46c54f244aa8562b9dc8f0649afa717692520380fa237489f73575', // task VM-1309 (guard_exceeded refuses one call, the run goes on)
    '523bc4ef2f4dbb353654166918d89c5f7610beb3ef0746f383be47c377d5b629', // task VM-1310 (secret-scan: allow marker on fake test values)
    'e4700c54f40003ce863f90a02c0995ead0e1688ca23a89be946e9025504225d2', // task VM-1604 (task review syncs merge_to, pushes and merges the task)
    'c68e710605373d131b1fef1c8c3f86eaf5b64bc1ce368306330947912faa049a', // task VM-1606 (cycle_full ends the run; no per-run task cap)
    '5e4061b7679da95193e62dc8d341b30efa746a47e857b6344d9c2334d7a439a0', // task VM-1644 (new tasks carry --paths)
    'c7d6b8e0e9fd83dff8d8b3978da2c88fcf2ac65bd65dcbdfc32b8c9bc71d9fbd', // task VM-1662 (owner checks need run evidence: --verified-in, --evidence, --left)
    '79df8b353e45a7c6a6cccf5a734657796d9e4310ed816e3dae9f3d9340f9ec5c', // task VM-1766 (--priority 1, not high; test rules name 1/2/3)
    'ec0626e05982b6bcec3be391fd3a00ca8da75b74233616ba12af827ea99fd6c0', // task VM-1777 (before/after screenshots of UI diffs)
    '2f3200dbacfeceea8299d6db9467fd99ca7931535ad96847a7e128ca4b566c04', // VM-1895 (vibem next --start, a refused start: take another task)
    'f0fe1f6639d613b50e6dc56527e7a7d124cad85f220acbb99efbd36d47071134', // VM-1898 (a red test: search first, a fix in review is no new bug)
    'f7093ef623f2ef5dda2b45024da0c1a8c147c4cdc5262efd3c9c86300152d128', // VM-1940 (file and claim: vibem task add --start)
    'b9d900475f2bbf2cdc7927c96884b4ff7786383102487b68c2b93ad01e7dabc2', // VM-1954 (deployed:<KEY> = the running master contains it)
    'bceb108fa3bd7729bc3a6bfc482a562dcc26b86c383b345aa7eebe37549b4b29', // VM-2126 (review_queue_full ends the run like cycle_full)
    'f4044839279adc6b138883665dad68092d902618420b5c745a62acac4b8f6d6f', // VM-3090 (never end the turn before a needed command ended)
    '24ba0f3ecada102a5c1dc660e6e67913d22101cc124c78c6fd14936eea9b4d9c', // VM-3122 (vibem assume --risky <kind> only for costly guesses)
    '70122223779028b4e6a89e31760c00be21214e83c61a0c666a8cf14b8d461784', // VM-3124 (owner checks split: --run-step, --owner-step, --run-cannot)
    '54a0776c7831c2e9876b63f1db8146ecc62fb9a2878ffd4a4ba343d4e1b569a4', // merge VM-3124 (owner checks split + --risky)
    '5e93dd72aaca59f534fbad4bacdb504760487385559ee272f66b5313dec0cc42', // VM-3161 (small own actions of a run instead of requests)
  ],
  test: [
    '9b596b317cfcdad4539888d91f4f7aa8b40165823ce3b2aa3d34570a0cf5b985',
    '7e94e444da58e715d14beb7bc1b2a12dd73de0c9c1cc6265109c9893a4a504b8',
    '5b2d2e0d5213127e30cc2baca04d16288ed6e1882026d96e1021b7f7ef2e54ee', // task 54
    '0d1363309e53bf63262d9eecca1c2d987f79a599d6e1c9358c9f0f26f3869bb2', // task 53
    '9e5e28fbec441bd6c2010ab76a6c1e99c0117f44ad769ae03fe405da2ecaea4b', // task 532 (verify the whole review queue)
    '7a9dfd6b7b56274c4a8687bf14e71b7d5f1f2aff397c8a6e7684390bfc6b788b', // task VM-89 (package caches persist per project)
    '6fb5588294a5e7ce467cb38abd595f22d3ccda667864f7818b677d61f30e12a5', // task VM-113 (owner checks: wait-owner)
    '4c694b69d2140909083f0a82a776040b1e3dc42ef53d02e943a91f81f0e57d09', // task VM-84 (checkpoint handoffs, no new task near the deadline)
    'a3bc6a20824e7cca88b30c9767d8cf755517d7a85e41f0ce6645ce14e2e05f0f', // task VM-109 (Docker in the run: reach test services by name)
    'fa0d148280b730c2d3472297b76d253d1bbc54273eeed0c30c029cce524a415e', // task VM-153 (push URLs are dead by design; the platform merges)
    'fba2afd652862c74609f66e5104a4996b361ba078eca4c35432b9f0d5dba875e', // task VM-154 (vibem run push saves work early)
    'df69337a98fcb91b62a3cfc980df63a8ce91fb38990d24f26a95626a5198b9ba', // task VM-244 (needs-you points and others' tasks go to vibem controller request)
    'a243de459dfb0ece4174a721d631ff25081cc32b56bf8ce159d95d65d9ff4171', // task VM-276 (commit before wait-owner; the item carries the pushed build)
    '02e8dfb1444c81003096515b0007bb5984a102880109485326d851a042784791', // task VM-511 (test runs loop vibem next until the queue is empty)
    '8dfe3f14b8eed05a139fa0e3bb73bb7efa1bd457ae92a0f3897ad762c4dddf54', // task VM-876 (vibem tool add instead of pkg install)
    '96959d94f840042404a658332394f82baa47dbf59f9f0b0a7b3d65c778fc10fb', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    '892479f6e26e05b2b92ef9001f2cecbe1e71c02e263a32794d00fc210fd102db', // task VM-806 (agents git push their own run branch)
    '358de534844a51e2492332c2b496afd3bb873eb318428cbea0e57b42b888d0a9', // task VM-927 (one question per inbox card, question groups)
    '137660d7c36bd82615927bed7955eaa0183eedcb1439ded7d6708d613f556e4d', // task VM-966 (wait by notification, no pgrep/sleep loops; leftovers killed)
    '97778176a76b63849b8da6313329cf0394bc79a85df0a06e067c7003da44e49b', // task VM-1044 (one test command at a time, stop the last one first)
    'd2ac55e0b8789b572b79b9617f4742d347b0656cd659f1cfe373895dfe660a23', // task VM-879 (task notes; controller requests only for what runs may not do)
    '7530357e2f55d533d42b29ddc8c5bb3fd537befd05033c9611167229ef734901', // task VM-882/VM-885 (notices; release and the wider duplicate cancel)
    '7dbebb359254a873f32af91b7bdb585f7a8a9b89a459101b82dfed4fc8399fa7', // task VM-887 (deferred follow-ups)
    'c161e765af757eb8b42093496dbbbea093fce605f37f427f395d263c0c5e0402', // task VM-888 (controller requests carry a cause)
    'f4704cca3e1f19348f5668c00b603151f819c0c3745c42986c51b7460b2ef9e8', // task VM-1046 (subtasks join the parent's lane; check task show before a lane request)
    '788923a90540366e8b062b7a0c3ea47055864ffe032880f3483eccf53413a74c', // task VM-991 (deployed:<KEY>[@pipeline], no deploy gate example)
    'd4d24296b2fba7af4c7c82a3b2f28c111bd14b2834d530d6b4d8804a44f16eb5', // task VM-1074 (read an item's or task's state before asking the owner)
    '1e59c6360541582bd5aa11f64c29194ef80cc24abb0356be1b622b63b0b35de9', // task VM-1309 (guard_exceeded refuses one call, the run goes on)
    'f6c09a35438e77b2d557ddc16678925f793692862a8db8460bbc397e870ba082', // task VM-1310 (secret-scan: allow marker on fake test values)
    '8ebcd9b70d148014474875c532bbe3180a2906a40b73c42f3a0d267166053cb5', // task VM-1437 (the gate with its default e2e selection)
    '80a74ff5ff48d5bd92cef74a4cb4b8b5b6e206e53daf9c812be321209555f611', // task VM-1498 (project test rules; moved to CLAUDE.md, VM-1547)
    'e79a6cd836091719675e552a917f5d44354bd48652b29bc7da510e5c548bb218', // task VM-1602 (verification levels; projects without a web UI skip browser checks)
    '25aa436ed3b970d0faa16e83255e4621058ddb81e5dd7fd49da113a3592c1afb', // task VM-1606 (a test pass verifies its work cycle)
    '8ddd651280281db515e14da1d5eedf6347dfaf2ba3b8003a95767e6fecd071e2', // task VM-1662 (owner checks need run evidence: --verified-in, --evidence, --left)
    '07fc5d78fbe1e3dbeb4a5d7697e0d69c0a062912ef6f455e881cf31585685875', // task VM-1766 (--priority 1, not high; test rules name 1/2/3)
    '2358cd9922c4c44be583e3aaad97d3d6da582494733a694660e5b9d2e4e83d68', // task VM-1786 (a test pass verifies at most 20 tasks)
    '2f89128be817423edd5a67b289bcdc3006e7fdaa7a6e943c1e465ed66a70a68e', // task VM-1777 (test runs add their own after shots of UI tasks)
    '58d13b7b8fcab43072af9445e501404c1f028d757ecfef530c959a0c511a31cc', // VM-1898 (a red test: search first, a fix in review is no new bug)
    'dcd1672877c32cd3eb15d4067de7f2ff00cebd931814c0c309d28055cdf859fe', // VM-1954 (deployed:<KEY> = the running master contains it)
    '55717413b9c2f8408a4e59f27d72c924e3daf755cda25807563d62ac61d30a1a', // VM-3090 (never end the turn before a needed command ended)
    '92d6502c81668b7d7296204a2973f4db36bc9a498f0d8544d9cbf7a6fec284a8', // VM-3122 (vibem assume --risky <kind> only for costly guesses)
    '67d10d8e8d32a126b0d152edd8342c7981c010b798f68cd8950c18ea71ca745d', // VM-3124 (owner checks split: --run-step, --owner-step, --run-cannot)
    'a9b84e556c668b82912a3eef7a6e477f64fdccec785d7c2fcb567e6930028ea4', // merge VM-3124 (owner checks split + --risky)
    'acad928a58e060c762419d4ec2c10b7a8d05f2612a3b8edc0dde3a4a2cf38eda', // VM-3161 (small own actions of a run instead of requests)
  ],
  merge: [
    '6f7f41d0798cd0d223b4b3add98ce2f2c5a5200d12dabeed261f76bf83a77ae0',
    'c7307fddca9a99e481d579f21c53f8971d11ffeb023f6a7cbccd17c106c57705',
    '1a6f8febd0f783d3c52dca2915382ffaca2f3cfffc9d09da919be92b40c9aea9', // task 54
    '27e2c9f486b5eacb12c7b3517268f01e2a163494c51627ab489b63a9f7c2823e', // task 53
    'd781758560090ff93f4042a12fe89c9787448304e49b7b6f87a216b4ac557592', // task VM-89 (package caches persist per project)
    'eca8244d2f21b57759c1dc5ea7afbd7e7cf02a1713a7304bde017726c29ceba6', // task VM-84 (checkpoint handoffs, no new task near the deadline)
    'fa787a063f75642877f4bd99af8f3cc3c207092bb855ff953b364e3dba0df411', // task VM-109 (Docker in the run: reach test services by name)
    'f4ec13f88df3bd16aff1b3df985634c60eba0a9aa3477bfdb4f05a9b4332dacd', // task VM-153 (push URLs are dead by design; the platform merges)
    'bdc6423e2f0c84faf104446cd14249ce647a030ddc77ee0de4e8bbfc80034a04', // task VM-154 (vibem run push saves work early)
    '37fb4b36c076627db291a49cdf20845bd5b8266704dea03f319eb21452fc7887', // task VM-244 (needs-you points and others' tasks go to vibem controller request)
    'e8b9fc31a3b5b7c28753ed23b0fef1301ae0a1117f79714d6ebb4aa0d89063f7', // task VM-327 (one merge run plans and merges every pending branch)
    '100f182a5867f99cafb1f9f75114192e78be07e33c9dd29c79091b72d94f4367', // task VM-787 (merge tasks filed during the run wait for the next merge run)
    '6187c372c534b1f924bedaa2a7c969619bed127b0e8b8baa085a91ca82a3b431', // task VM-876 (vibem tool add instead of pkg install)
    'cc25647df6431103b1aa738fb628aa12177a70dbeac3dde729c670eb6e5b61c0', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    '3a67139784b903d28231b2f396abc69d73ced8124f1bdc530c29b3bab9a20889', // task VM-806 (agents git push their own run branch)
    'a8b98ed23d417b52527edddcacecadd33f9de027c0522decee5810b9c82b94cd', // task VM-927 (one question per inbox card, question groups)
    'd45963a59cb7b798be61f70bc1dffc2ab2a53b7fbf186e89b76cf842d5d2b56f', // task VM-966 (wait by notification, no pgrep/sleep loops; leftovers killed)
    'b3e6c45db671fa9e8fcd098924687239359c5b4fe30f09b158bbc62b84dcf7d7', // task VM-1044 (one test command at a time, stop the last one first)
    '72a8bd21a9fa8d7824ecf3dff222396d01dd081074a8560ff7e187b7138820ee', // task VM-879 (task notes; controller requests only for what runs may not do)
    'a3f8115dce3fac6b0082bb713310efe09d6efa102687dbf5c019102137aa636d', // task VM-882/VM-885 (notices; release and the wider duplicate cancel)
    '5215b20621c645d053d3d83d28a406902ec34285695eef76e27a5e2bfc808d4a', // task VM-887 (deferred follow-ups)
    'aa0d12506bbad6e36d547270a0160b2ce96e8c3a18470054d2b5fdb0d2c40777', // task VM-888 (controller requests carry a cause)
    'af95633493e95468b016e8d84a5763b24f5a459848c7d86f05c87bfbbd53a78e', // task VM-1046 (subtasks join the parent's lane; check task show before a lane request)
    '68ccf68e0f1fb07d45d838cb8ee5c9f86d1e4fe65b761016580d587eef44583c', // task VM-991 (deployed:<KEY>[@pipeline], no deploy gate example)
    'cca8ba1fb71d9af07f3ba5a10d29630b5debbab42ad400dc9f9b4681f4bba480', // task VM-1074 (read an item's or task's state before asking the owner)
    'a1a8952de178eda41e8f184c37825f0e158c2da2ba3b063529a62bf4a4d90b71', // task VM-1309 (guard_exceeded refuses one call, the run goes on)
    '84548e944a99d9be470adae19b481e613b9149dc818594a64a768acb63221365', // task VM-1310 (secret-scan: allow marker on fake test values)
    'c0c0a9a3e616c64b330f986e45668cd0b55825d97365219f4031b701cdbf3962', // task VM-1766 (--priority 1, not high; test rules name 1/2/3)
    '464cdbb8281cfcac092e46c38fe8b4575c2c43e2cf1c9841fa3b53819bf6c50b', // VM-1954 (deployed:<KEY> = the running master contains it)
    '28a496ffeaeb269419b586d134fb932a9f39cc544f5134aaa27b062c5c95b39a', // VM-3090 (never end the turn before a needed command ended)
    'bbc276cab22548decfdb8aa88bcb19109753c34c8b9b31a6de487321e56da1f7', // VM-3122 (vibem assume --risky <kind> only for costly guesses)
    '92e5150bd514ba9d6e693790b69668f0f0759550668e43cbb30b4d1fc2fc7ba1', // VM-3161 (small own actions of a run instead of requests)
  ],
  research: [
    '847a545fdf42a5a2fa824247a6fd465153bcbc4efc4963c838fe56197f0d5f1c', // task VM-262 (seeded like the work modes)
    'c6304b3da5cf8c80edd61ab44c70eee77b6a145adc4819aed6946abdf47c0d75', // task VM-445 (raise the task limit once, then file)
    '66c4bb1d16364b8daf1da85290effb5fc1bad039f856aa1b1205a0fdebba39d7', // task VM-876 (vibem tool add instead of pkg install)
    'f58228ae88534a5e291239c2d760616017fce45abab010d6b0288d91d203a9da', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    '44d5cbe2ea2dc228384d46bfc6a44e447544737df3ac55e0ba584123d3559221', // task VM-806 (agents git push their own run branch)
    '6a7ec66285b00fe417d047bbe75f220473ea9be99e34268b6267012277117136', // task VM-927 (one question per inbox card, question groups)
    '50b97460a1450b80a8475049f52891955e61013cb0fc9fea598426ba38ec3703', // task VM-966 (wait by notification, no pgrep/sleep loops; leftovers killed)
    '74433b3cc4b1f0704db1fcba54719da960d41456ee8d394ff22233447c5e5dc1', // task VM-1044 (one test command at a time, stop the last one first)
    '8d7d358aaa8619d9f907f47ca564a4a7a0f9c8763179d343ccdaa389f171eb0f', // task VM-879 (task notes; controller requests only for what runs may not do)
    '68eb74fad5b12ecb718e8109310784791db445f47afd678a10d3051aff59b696', // task VM-882/VM-885 (notices; release and the wider duplicate cancel)
    'fb4f5677b1fdac151112aa3928fbbc28854ece58edafff1b5c5a7c34ad88305b', // task VM-887 (deferred follow-ups)
    'f3fb12406fbf5273ea1b0c63310c3af8d1917d2afebe19d074570d2364e0e270', // task VM-888 (controller requests carry a cause)
    '612517c3fcfe27e09398d06f82e5e0a5138940c6558b8603a3bbf8bf9f8ba6ce', // task VM-880 (file any type as backlog, bulk)
    '38571e16be03d76a6437e4d3e03c68561fc2efabee630b275b151b6b496ed3b4', // task VM-1046 (subtasks join the parent's lane; check task show before a lane request)
    '9399fd5bf8e2276d024387dda94a1a4b849fc951367f1e87a68407ac775b76b8', // task VM-991 (deployed:<KEY>[@pipeline], no deploy gate example)
    '908f8958f52c98ff90f504826a7347dca5c297ba1b0b2187a630e52060b6c923', // task VM-1074 (read an item's or task's state before asking the owner)
    '2141327df0e5d472f6e739a9f3013d0f7eeda4e9df78fb0cab3b4e8d6d9fdd97', // task VM-1309 (guard_exceeded refuses one call, the run goes on)
    '9e79541f3287145e1763579ede7f71438dca16a491dbe6cb4fdd0e2d1233be8f', // task VM-1310 (secret-scan: allow marker on fake test values)
    'eb6baa10b180df247a904e6204076a202404bcfbc48c80929bef448fbcb25c18', // task VM-1617 (code a task asks for: file dev tasks)
    '1093b5262d0858d0cc41edbef2b1521b8c602dcf1739888261b829d12c288c05', // task VM-1656 (commit the proposal before filing its follow-ups)
    '703da8b05d359aef3ae79b9c1458e3c5e0b0141cb71306a6baa598ac30971951', // task VM-1766 (--priority 1, not high; test rules name 1/2/3)
    '1ea8e277d8bfbc8ed2c12c20e0f14d1ef4ac9cf697d3f2e3bd84a30a1cd87aa0', // task VM-1840 (task_types.research.guards; the dev builder options apply)
    'a0dc35b367c85f88ddaa403494c2027993a516d4654f8e331d1b1f44a462dcd6', // VM-1954 (deployed:<KEY> = the running master contains it)
    '560201ef98dc95bc5377a099af155dcd22cb2c0375e81b9ec51ff9fcd3aad9cb', // VM-2994 (no backlog task numbers)
    '7f871f637cf14eee3e63dc83c11aa2bdc2883390bc429bd5ccc9c9c9a481f57f', // VM-3090 (never end the turn before a needed command ended)
    '0c72ac63c4d1a18a799ddfd5111fba83602341e71095d07486e8ab3a0e8d0839', // VM-3122 (vibem assume --risky <kind> only for costly guesses)
    '03486d9b0329cb306c4e8fddafaf58d4362c1ad51c9447c2e9469febb9137eba', // VM-3161 (small own actions of a run instead of requests)
  ],
  design: [
    '2175021843b436261645a2823ec527c7cd7391cd2e9e9d7794f2944588c79381', // task VM-521 (design side mode)
    '365c0e4e5862657904bbdeb6b2a18ce1a5c2d18e164f16c04e12fb84389e2c86', // task VM-536 (no Artifact/DesignSync tools; repo mockups)
    '52cc6fce4832ec41c29c3af2907cd1d51294494e8a72db68a7112bf5c024e3fb', // task VM-218 (requested changes start from the previous proposal)
    'e6d4b41ae63abd11dcaa5f1a5616d70d9719c6ddf6b322a187258546a451b710', // task VM-504 (design variants write to their variant folder)
    '3d796bf03d02e607b4423e24a763e199ace36ab940705bd2833bb3b8eab213a2', // task VM-876 (vibem tool add instead of pkg install)
    '7d2b8fdbdb1ecaa4cf801e97d77d63a8f3106ce6f010f2abcd5725b56219047e', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    'e0078fb7d75616ccbcb26ef71a6681aff20cec11535a60310953cfe812b20788', // task VM-806 (agents git push their own run branch)
    'f5ae4dac93dc62da84828cf2400d5e8644f207befe4e8f53c2f84a0a46bf9795', // task VM-927 (one question per inbox card, question groups)
    'c4b1b5f32bc6625750242346c2104cd71ba410ef70bc72edb42200c42be4fa48', // task VM-966 (wait by notification, no pgrep/sleep loops; leftovers killed)
    'e1489aab8107d2d972998a6d238249acc620b8e15ffd1eb329c68d831e4e5e2e', // task VM-1044 (one test command at a time, stop the last one first)
    '4f49d2b68a2e8a7176c8839238336f2a9776b37ce85d1a5e0f68a89f1c79039d', // task VM-879 (task notes; controller requests only for what runs may not do)
    'be93fcb809473ee3ecfdf3d0fa8502448a85af55c110a18640554eb78225f304', // task VM-882/VM-885 (notices; release and the wider duplicate cancel)
    '944eb97f75f19404c2a752c7b352f49db79e10cf1504f60aaa7a8cfe3b7a89a7', // task VM-887 (deferred follow-ups)
    '033bd9aec10597d266b3eff02c88d658aa406a0e0caf9a5491a1866adbef8fe3', // task VM-888 (controller requests carry a cause)
    '9a69f303f0f89ce5b764773e54ff991eb41a4b6bba89daa3595bdd673f54651b', // task VM-880 (file any type as backlog, bulk)
    '9287f94826057eae3f3e6aba3a22501cc3da07e384d458d2dd0230328f62f953', // task VM-1046 (subtasks join the parent's lane; check task show before a lane request)
    'dda4010e92c6d09b17b69d2149af814c26c5c2aa2733d694f0a4ebaa57812757', // task VM-991 (deployed:<KEY>[@pipeline], no deploy gate example)
    '7387367b8a2144bab09a0b0826fb8696341abf20031bf354d82ddd58f8ee597a', // task VM-1074 (read an item's or task's state before asking the owner)
    '06dd9e42f064a61e2a8565269153328bcbb3b2de3feb7ee56e9349829d548180', // task VM-1309 (guard_exceeded refuses one call, the run goes on)
    '9f061c78fe181253418288ea4679cf54a8d88ed24711a49fab684024e2a15417', // task VM-1310 (secret-scan: allow marker on fake test values)
    '3839a71aa920295aa319fe893d4c1ee1292de513b5b8fc2d544a3507eae443fc', // task VM-1617 (code a task asks for: file dev tasks)
    'e21707fda720e20eb6f717558c5ad4ae9b4315f28ba069b15fc4ce980ca86e43', // task VM-1766 (--priority 1, not high; test rules name 1/2/3)
    '55bcc2829e9e67f64d71299a83fd20dbd2aa3c1baf4f8583f05fa7efa2f0e307', // task VM-1840 (the dev builder options apply)
    '935036d27f80664652b0996654ecc81a2165daa326f51e370af31558af475bb9', // VM-1954 (deployed:<KEY> = the running master contains it)
    '44c6c415c8c0d82994b3b27c66b3588a0a4bcf5eb597f3fe4784f89d8b7bec43', // VM-2994 (no backlog task numbers)
    '436f1e0df31ec2f557360e0e00ea39b6f7d0112d050ea01bcaa317565bad31fb', // VM-3090 (never end the turn before a needed command ended)
    'f7e088d315ddca682f3fd4508c3a8187abd34192491405339f4856598506d170', // VM-3122 (vibem assume --risky <kind> only for costly guesses)
    'f61d918e26b0c803791a65793f3e7c9353a0ad2e68ca8b9c826b5428b36140eb', // VM-3161 (small own actions of a run instead of requests)
  ],
  controller: [
    '21ecad1a697f5ff4de2e8151021b0873981be09da50418996e95ac5d7e3109e3',
    '3b780fbe76e2dbfad48cca9f634998562a3cce7ca2f06cbb10b11a5c33adee4c', // task 44
    'a6aa8fa1a42d38549f1240c64b8b55bb51429893a748628664a1cac85aad8565', // task 147 (destructive calls need the owner's confirmation)
    '093978d3f486158d4a6b8cf8e7b9baea084e7bef845b2d63bb8d6bb6acf43a35', // task VM-150 (attach the owner's files to tasks)
    '4a450ee9f6f45ec0a3d7a931d542a626db886b3b599482601cbe9ca50af147c4', // task VM-75 (what the controller can and cannot do)
    '00f2de25266e05fa47a08fbafde22a9ba07a81019c0704b482fb879a866602e3', // task VM-264 (owner-only settings under the allow_all danger switch)
    'd185af43bf13386701db198d941742052b5e4d2ada2851c321af9595123846ad', // task VM-290 (owner-only actions under allow_all, never-list)
    'caa8a99d6f6779f51e9579fb4e352234863b28b7f9751bc15be121992dbfbe87', // task VM-344 (any task status with a reason, source owner, artifact rm)
    'd5e6c3fb6d95916029cac6fac3a4cc14104ec054f59cc1fc727130fa3d0bb34f', // task VM-812 (the CLI is primary: no 'or the vibem MCP tools')
    'efbff9216dc99f8dce16716868e647a1fc81cbab845a5b7c9b56e97023a1d1d2', // task VM-814 (CLI primary, MCP for long bodies, command names, no curl/parsing/sleep)
    '0fc71b83161d98bf5042bb16bde3da6b6eed9bdc66f2f14b9f267081101ea90a', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    'd0c61021fbc744d86caba7440a34d77f5c418bbb6ab242accfd5e70cfff5cc96', // task VM-806 (agents git push their own run branch)
    '74e5e12e7505769359c25f670b808ba907092e20e5c5352178f31191406657d1', // task VM-927 (one question per inbox card, question groups)
    'efa1a9d204a1668c66726f964956191251f4480ded1b99c12f646a5e3d4547ab', // task VM-996 (questions window in the chat)
    '911a5185f1cae6d997b4a3b4b6652b96153bbc61179935bbcc2a096c2a3963c9', // task VM-998 (propose owner-only calls to apply)
    '679e7f647f5544294c2473e73331f25baf0914becd7ce1961154cbac756c9da8', // task VM-999 (chat windows in one rule, plan)
    'e5692c245b6485fcf240a964f4fdfabee7db5dec4056c3a2d2d13693de8f8173', // task VM-1000 (diff windows)
    'db76769c1522059a394135a3c345b146fa5fab5e88f5a1a19cd460ed725c079b', // task VM-1035 (approved calls run by the master)
    'a494bcdae1459fee1f394c22c447b8111a7b3ce871d02cc6c89a6810f3a43e49', // task VM-1078 (credentials through chat requests)
    '464fdcd0d2248805d3804d5f668ba19d0b8da404fa423bcc4b79fbfe5655685a', // merge VM-1106 (chat windows + approved calls run by the master + credentials)
    'd20f6588b7996c3e01cf035381a6493e4af9ddaa48a299079a8da3da6f980446', // task VM-1001 (progress cards)
    '8c443160df8b7563540a9c3c26788dfa3906266fdf593d20f1cc8127188f365e', // merge VM-1107 (VM-1106 controller rules + progress cards)
    '6ab70766467da08450a8f8d366170d999be6820a0231ce3ce0c63f525a03da84', // task VM-1002 (follow-ups)
    '2a40040452747506cbf3c735eca35442b6039d7440ae65de7ceef32c1b21b3dc', // task VM-1003 (tables and charts)
    '838c9558090def9ea4c5bdefb013790f9b916d361e42e8b360848c0186869f41', // task VM-992 (deploys and commands on servers are pipelines)
    '637699a1db24c7e222710b08858bda3536edba1e54a3ec92c7f12455af70b2d2', // task VM-1413 (follow-up ls and rm)
    'ee7d1ed68711101926bc28152ae1c0879087f94a2455339dcda722d201cc23bf', // task VM-1767 (owner-only refusals become cards)
    '7b947ff80a6b1687e7cc3b9451116b0da53e04ade416f458768374bd1be511b0', // VM-1723 (owner-only workflow.*)
    'f9092dc501fc5bfb598ec4fa7561fa2a6e934befb5dab952382aa466e8b3122d', // VM-1769 (provider reads, repo cat/heads, appends, run steps: no curl)
    'c7782b0a38b3f65dc72853655b50d2f4fa7deb190d789b3f06b2e1b18538d0c7', // task VM-3111 (confirmations as cards in the chat)
    'd41d353008b820f8a62983f1bf4953e886fe9db5fc66e32cdaeac4e7b76702ab', // VM-3159 (requests from runs in their cards)
  ],
  chat: [
    'edf20dc8a3b2fddfa4a1019870528662c0d63bdd4f149ad67caf0e95fcebc86b', // task VM-813 (built-in chat harness)
    'be0295912233f1588757bbce541c0b16430229b9937df4be28cfaaf8a98f5e6e', // task VM-804 (git reads: fetch sees later branches, vibem repo clone/fetch)
    'b545657267324e47ec96e3636feda03a62c3ff4e1e25d6c84da055c80a215e26', // task VM-806 (agents git push their own run branch)
    '0c0f2693c895e49552bca30e539dcffbaefd460792b1415d8a7c0c7af2d9427b', // task VM-996 (questions window in the chat)
    'f8ef409b8631e9749d6516aa02ffc9eaaf45bbc8479d3a65ccad68795ead3de9', // task VM-1078 (credentials through chat requests)
    '8bb5e8b8f8896c2281c49dfc14659acec4c3984601b1fbab2468912703158ebb', // merge VM-1106 (questions window + credentials)
  ],
};

/** Fingerprint of a prompt body for {@link HARNESS_PREVIOUS}. */
export function harnessHash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

/** Rough token count (≈ 4 characters per token), as used for MCP schema costs. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
