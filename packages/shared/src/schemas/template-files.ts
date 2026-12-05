/**
 * Workspace files a saved project template takes from the workspace repo when the caller sends none (SPEC §17.14,
 * task VM-777); the CLI reads the same list from a local checkout. Zod-free (exported by `@vibem/shared/light`).
 */
export const TEMPLATE_WORKSPACE_FILES = [
  '.vibemachine/rules.md',
  '.vibemachine/Dockerfile',
  '.vibemachine/setup.sh',
  '.vibemachine/README.md',
  '.gitignore',
] as const;
