## Unconfirmed leads (not filed)

The reviewers' leads, from reading only, are kept per area with what they found sound and what they did not reach:
`parts/notes/<area>-notes.md`, section "Leads". The strongest of the sixth run:

- Node: a host run whose user has uid 1000 on a node that runs as root may find its cloned files owned by root (`nrem`).
- Node: a master that crashes again and again never triggers the "master down" alarm, because each start resets it (`nrem`).
- Budget: limit items that are closed when a project is archived or trashed count as dismissed after a restore (`auth`).
- Settings export leaves out the env variables and mounts of nodes (`auth`).
- Git: a cached branch `release` that is gone on the server blocks fetching a later `release/1.0` in the mirror and scan
  caches (`gitx`).
- Pipelines: a retry of an agent step may start while the run being stopped still works, for about 90 seconds (`runx`).

A leftover in the docs, not filed: SPEC §17.38 still says a null `schedule.timezone` means the master host's zone. §17.24,
API.md and the VM-1736 decision say UTC.
