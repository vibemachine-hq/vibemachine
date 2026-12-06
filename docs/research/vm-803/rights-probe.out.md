| capability | dev | test | ptest | merge | research | design | chat | pctl | gctl |
|---|---|---|---|---|---|---|---|---|---|
| task: list project tasks | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: read a task of another project | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| task: edit own task (description) | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: edit another's task description (overwrite) | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: edit another's acceptance (overwrite) | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: set another's priority | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: add a dependency to another's task | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: set another's status (PATCH status) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: set allow_tasks on another's task | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: overwrite another task's handoff | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: start own ready task | ok | 403 | 403 | ok | ok | ok | ok | ok | ok |
| task: own in_progress → review | ok | 403 | 403 | ok | ok | ok | ok | ok | ok |
| task: move another's ready task to review (start) | ok | 403 | 403 | ok | ok | ok | ok | ok | ok |
| task: verify a review task | 403 | ok | ok | 403 | 403 | 403 | 403 | ok | ok |
| task: cancel a run-filed duplicate | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: cancel an owner-filed duplicate | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: reopen a task | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: file a feature | ok | ok | ok | ok | 403 | 403 | ok | ok | ok |
| task: file a P0 bug | ok | ok | ok | ok | 403 | 403 | ok | ok | ok |
| task: bulk file | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: history revert of a task | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| lanes: list | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| lanes: open a lane | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 conflict | 409 conflict |
| scheduler: next (own mode) | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| scheduler: next (mode=merge) | 403 | 403 | 403 | ok | 403 | 403 | 403 | ok | ok |
| runs: start a run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 conflict | 409 conflict |
| runs: list runs | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: show own run | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| runs: show another run of the project | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: transcript of another run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: system log of own run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: a run of another project | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| runs: stop another run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | 409 conflict |
| runs: steer another run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 conflict | 409 conflict |
| runs: controller request (own run) | ok | ok | ok | ok | ok | ok | ok | 403 | 403 |
| memory: search | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| memory: add a fact | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| memory: replace project state | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| inbox: list | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| inbox: ask a question | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| inbox: file an owner_task | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| inbox: read another's item | 404 not_found | 404 not_found | 404 not_found | 404 not_found | 404 not_found | 404 not_found | 404 not_found | ok | ok |
| inbox: answer another's question | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | 409 invalid_transition |
| artifacts: list project artifacts | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| search: project search | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| activity: project activity | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| config: read project config | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| config: change project config (modes.dev.effort) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| config: read global config | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| config: change global config (schedule.quiet_hours) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| prompts: edit a project prompt (not agent-editable) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| nodes: list | ok | ok | ok | ok | ok | ok | ok | 403 | ok |
| nodes: inventory | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| nodes: remove an image | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 404 not_found | 409 conflict |
| nodes: remove a volume | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 confirmation_required | 409 confirmation_required |
| nodes: exec as node user | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 conflict |
| git: project repos | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| **owner-only** secrets: list | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** secrets: write | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** tokens: list | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** tokens: mint an owner token | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** inbox: read a secret answer | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** danger: switch on | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** config: controllers.allow_all (global) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** config: controllers.allow_all (project) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** config: gates (global) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** config: gates (project) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** inbox: answer a gate approval | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** nodes: exec as host (root) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 409 conflict |
| **owner-only** nodes: runtime.allow_host_exec | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **owner-only** nodes: runtime.allow_full_access | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 |

Non-403 refusals:

- lanes: open a lane / pctl: parallel lanes are off for this project (parallel.max_lanes = 1); only the owner can raise it
- runs: start a run / pctl: no node can take the run: pi: not connected
- runs: steer another run / pctl: run 01M86G03C88XGPCR05195Y19GP is stopped; only running runs can be steered
- lanes: open a lane / gctl: parallel lanes are off for this project (parallel.max_lanes = 1); only the owner can raise it
- runs: start a run / gctl: no node can take the run: pi: not connected
- runs: stop another run / gctl: run 01M86G03C88XGPCR05195Y19GP already ended (stopped)
- runs: steer another run / gctl: run 01M86G03C88XGPCR05195Y19GP is stopped; only running runs can be steered
- inbox: read another's item / dev: inbox item not found
- inbox: read another's item / test: inbox item not found
- inbox: read another's item / ptest: inbox item not found
- inbox: read another's item / merge: inbox item not found
- inbox: read another's item / research: inbox item not found
- inbox: read another's item / design: inbox item not found
- inbox: read another's item / chat: inbox item not found
- inbox: answer another's question / gctl: cannot answer an item that is answered
- nodes: remove an image / pctl: image not found on node pi
- nodes: remove a volume / pctl: this call needs the owner's confirmation: inbox item 01M86GYD3G46H6Y3DRNBM97372 asks for it — tell the owner, wait for the approval, then repeat exactly this ca
- nodes: remove an image / gctl: the node is not connected
- nodes: remove a volume / gctl: this call needs the owner's confirmation: inbox item 01M86GYQV8WHH60VF0GTKK40RC asks for it — tell the owner, wait for the approval, then repeat exactly this ca
- nodes: exec as node user / gctl: the node is not connected
- nodes: exec as host (root) / gctl: the node is not connected
