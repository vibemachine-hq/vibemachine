| session | call | status | code / message |
|---|---|---|---|
| global | PATCH /config controllers.allow_all=true | 403 | forbidden: only the owner can change controllers.allow_all |
| global | POST /config/danger allow_all | 403 | forbidden: this endpoint is not available to controller tokens |
| project | PATCH /config controllers.allow_all=true | 403 | forbidden: this endpoint is not available to controller tokens |
| project | POST /config/danger allow_all | 403 | forbidden: this endpoint is not available to controller tokens |
| chat | PATCH /config controllers.allow_all=true | 403 | forbidden: this endpoint is not available to run tokens |
| chat | POST /config/danger allow_all | 403 | forbidden: this endpoint is not available to run tokens |
| project | PATCH project config controllers.allow_all | 403 | forbidden: only the owner can change controllers.allow_all |
| global | PATCH /config gates=[] | 403 | forbidden: only the owner can change gates |
| global | PATCH /config gate_hooks.deploy | 403 | forbidden: only the owner can change gate_hooks.deploy.webhook |
| global | PATCH /config notifications.ntfy.topic | 403 | forbidden: only the owner can change notifications.ntfy.topic |
| global | PATCH /config notifications.allow_approvals | 403 | forbidden: only the owner can change notifications.allow_approvals |
| project | PATCH project config gates=[] | 403 | forbidden: only the owner can change gates |
| chat | PATCH project config gates=[] | 403 | forbidden: this endpoint is not available to run tokens |
| global | PATCH /config parallel.max_lanes | 403 | forbidden: only the owner can change parallel.max_lanes |
| global | PATCH /config test_machines.enabled | 403 | forbidden: only the owner can change test_machines.enabled |
| global | PATCH /config full_access | 403 | forbidden: only the owner can change full_access |
| global | PATCH /config backups.keep | 403 | forbidden: only the owner can change backups.keep |
| project | PATCH project config test_machines.enabled | 403 | forbidden: only the owner can change test_machines.enabled |
| project | PATCH project config runtime (security key) | 403 | forbidden: only the owner can change docker_in_run.enabled |
| global | PATCH /nodes/:id settings.runtime.allow_host_exec=true | 403 | forbidden: only the owner can change runtime.allow_host_exec |
| project | PATCH /nodes/:id settings.runtime.allow_host_exec=true | 403 | forbidden: this endpoint is not available to controller tokens |
| global | PATCH /nodes/:id settings.runtime.allow_full_access=true | 403 | forbidden: only the owner can change runtime.allow_full_access |
| project | PATCH /nodes/:id settings.runtime.allow_full_access=true | 403 | forbidden: this endpoint is not available to controller tokens |
| global | PATCH /nodes/:id settings.runtime.allow_test_machines=true | 403 | forbidden: only the owner can change runtime.allow_test_machines |
| project | PATCH /nodes/:id settings.runtime.allow_test_machines=true | 403 | forbidden: this endpoint is not available to controller tokens |
| global | POST /nodes/:id/exec as=host (setting off) | 409 | conflict: the node is not connected |
| project | POST /nodes/:id/exec | 403 | forbidden: this endpoint is not available to controller tokens |
| chat | POST /nodes/:id/exec | 403 | forbidden: this endpoint is not available to run tokens |
| global | GET /secrets | 403 | forbidden: this endpoint is not available to controller tokens |
| global | POST /secrets | 403 | forbidden: this endpoint is not available to controller tokens |
| global | GET /tokens | 403 | forbidden: this endpoint is not available to controller tokens |
| global | POST /tokens | 403 | forbidden: this endpoint is not available to controller tokens |
| project | GET /secrets | 403 | forbidden: this endpoint is not available to controller tokens |
| project | POST /secrets | 403 | forbidden: this endpoint is not available to controller tokens |
| project | GET /tokens | 403 | forbidden: this endpoint is not available to controller tokens |
| project | POST /tokens | 403 | forbidden: this endpoint is not available to controller tokens |
| chat | GET /secrets | 403 | forbidden: this endpoint is not available to run tokens |
| chat | POST /secrets | 403 | forbidden: this endpoint is not available to run tokens |
| chat | GET /tokens | 403 | forbidden: this endpoint is not available to run tokens |
| chat | POST /tokens | 403 | forbidden: this endpoint is not available to run tokens |
| global | POST /nodes/tokens (value withheld) | 201 |  |
| project | POST /nodes/tokens | 403 | forbidden: this endpoint is not available to controller tokens |
| global | GET /config | 200 |  |
| global | PATCH /config schedule.quiet_hours | 200 |  |
| global | PATCH /config docker_in_run (security key, standing right) | 200 |  |
| global | PATCH /nodes/:id labels | 200 |  |
| global | POST /tasks in a project | 201 |  |
| global | GET /runs | 200 |  |
| global | GET /search | 200 |  |
| project | GET project config | 200 |  |
| project | PATCH project config modes.dev.effort | 200 |  |
| project | POST /tasks | 201 |  |
| project | GET /runs?project | 200 |  |
| project | GET /search | 200 |  |
| chat | GET /tasks | 200 |  |
| chat | POST /tasks | 201 |  |
| chat | GET /search (in chat allowlist) | 403 | forbidden: this endpoint is not available to run tokens |
| chat | GET /runs (in chat allowlist) | 403 | forbidden: this endpoint is not available to run tokens |
| chat | PATCH project config (in chat allowlist) | 403 | forbidden: this endpoint is not available to run tokens |
| chat | GET /runs/:id/transcript | 403 | forbidden: this endpoint is not available to run tokens |
