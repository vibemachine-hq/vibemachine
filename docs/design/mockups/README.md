# Design mockups (reference copies)

Exported 2026-11-27 from the private Design artifact (https://claude.ai/artifact/QUNbKoWfYfghD1WSjuEKRk) so agents can
compare the implementation with the mockups without access to claude.ai. One file per artboard in `project/`
(`*.dc.html`): markup + inline CSS tokens + sample data in the `renderVals()` script. They depend on the artifact's
runtime (`support.js`, `sc-for`/`sc-if` templating) and do **not** render standalone — read them as a layout/markup
reference together with `docs/DESIGN.md` (which wins where they differ). `project/canvas.json` lists the artboards.

Later changes not drawn in the mockups (DESIGN.md wins):
- `Chats` and every other chat composer: the shared `Composer` (DESIGN §4, task VM-70) — toolbar inside the box under
  the text, square send icon button on the right, hint centered under the box — replaces the drawn "Send" button row.
