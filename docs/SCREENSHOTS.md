# Screenshots

The web UI of VibeMachine with demo data. Dark is the default theme (without a choice of your own the UI follows your
system's light/dark setting); the theme control is at the bottom of the sidebar (System, Light, Dark).

All images come from `scripts/docs-screenshots.mjs`: it seeds a throwaway master with demo data, takes every screen
at desktop (1440 px) and phone (390 px) width and replaces this directory's PNGs. Refresh them with
`pnpm build && node scripts/docs-screenshots.mjs` (one screen: add its name, e.g. `board`).

## Dashboard

Live runs, what needs you, nodes and account usage.

<img src="images/dashboard-desktop.png" alt="Dashboard, desktop" width="74%"> <img src="images/dashboard-phone.png" alt="Dashboard, phone" width="22%">

## Project board

Tasks in every state, parallel lanes, a live run on a task.

<img src="images/board-desktop.png" alt="Project board, desktop" width="74%"> <img src="images/board-phone.png" alt="Project board, phone" width="22%">

## Task

A task with its run, fields, description and acceptance criteria.

<img src="images/task-desktop.png" alt="Task, desktop" width="74%"> <img src="images/task-phone.png" alt="Task, phone" width="22%">

## Run

A dev run's transcript: the agent's messages and grouped tool calls, its task and branches.

<img src="images/run-desktop.png" alt="Run transcript, desktop" width="74%"> <img src="images/run-phone.png" alt="Run transcript, phone" width="22%">

## Controller chat

The global controller answers with chat widgets: a chart, a table and a questions window.

<img src="images/controller-desktop.png" alt="Controller chat with widgets, desktop" width="74%"> <img src="images/controller-phone.png" alt="Controller chat with widgets, phone" width="22%">

## Inbox

Questions, approvals and agent decisions waiting for the owner, grouped by project and task.

<img src="images/inbox-desktop.png" alt="Inbox, desktop" width="74%"> <img src="images/inbox-phone.png" alt="Inbox, phone" width="22%">

## Nodes

The machines that run agent sessions and the ones being added.

<img src="images/nodes-desktop.png" alt="Nodes, desktop" width="74%"> <img src="images/nodes-phone.png" alt="Nodes, phone" width="22%">

## Settings

<img src="images/settings-desktop.png" alt="Settings, desktop" width="74%"> <img src="images/settings-phone.png" alt="Settings, phone" width="22%">

## Setup wizard

The first screen of a fresh install: the setup code from the master log and the owner password.

<img src="images/setup-desktop.png" alt="Setup wizard, desktop" width="74%"> <img src="images/setup-phone.png" alt="Setup wizard, phone" width="22%">

## Light theme

The same UI in the light theme.

<img src="images/dashboard-desktop-light.png" alt="Dashboard, light theme, desktop" width="74%"> <img src="images/dashboard-phone-light.png" alt="Dashboard, light theme, phone" width="22%">

<img src="images/board-desktop-light.png" alt="Project board, light theme, desktop" width="74%"> <img src="images/board-phone-light.png" alt="Project board, light theme, phone" width="22%">
