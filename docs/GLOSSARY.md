# VibeMachine glossary

Plain-language definitions shared with the term hints in the web UI. Generated from `packages/web/src/ui/glossary.json` with `pnpm docs:glossary`.

<a id="lane"></a>
## lane

A lane groups tasks that can be worked on in parallel. Its paths and run limit help keep related work together.

<a id="lane-limit"></a>
## lane limit

The most lanes that can be open at once, which is also how many dev runs work at the same time. Their merges still happen one after another, and a test session runs alone.

<a id="cycle"></a>
## cycle

A cycle is one pass through development, merge and test work. The next cycle starts after the current work is merged and checked.

<a id="work-cycle-mode"></a>
## work cycle mode

This setting controls whether development, merge and test runs happen in ordered phases or overlap. Direct mode keeps phases separate; parallel mode runs available work together.

<a id="run-mode"></a>
## run mode

A run mode tells an agent what kind of session to perform. Development changes code, testing checks it, and merge integrates reviewed work.

<a id="guard"></a>
## guard

A guard is a check that can stop work when a required condition is not met. The message explains what needs attention.

<a id="gate"></a>
## gate

The gate is the project's automated quality check. It runs the required checks before work can be merged.

<a id="pipeline"></a>
## pipeline

A pipeline is a sequence of steps that builds, tests or deploys project software. Each step reports its result.

<a id="workshop"></a>
## workshop

A workshop is a temporary project workspace for trying an idea or exploring code. You can promote it to a product project when it is ready.

<a id="owner-check"></a>
## owner check

An owner check asks you to confirm something that an agent cannot verify itself. Its instructions explain what to inspect.

<a id="diagnosis"></a>
## diagnosis

A diagnosis is a failed run or merge problem handed to the controller with its facts. The controller finds the cause, acts on it and reports the outcome in one line.

<a id="controller"></a>
## controller

A controller is the project's planning assistant. You can chat with it to shape work and answer questions.

<a id="node"></a>
## node

A node is a machine connected to the master that runs agent sessions. A project can use one or several nodes.

<a id="account"></a>
## account

An account is a provider login that an agent can use for coding work. Its availability and usage limits affect which runs can start.

<a id="integration"></a>
## integration

An integration connects VibeMachine to an external service. Examples include git hosting, a container registry, notifications, AI accounts and issue trackers.

<a id="pre-merge-gate"></a>
## pre-merge gate

A pre-merge gate checks a change before it is merged. It can require selected checks or approvals to pass first.

