/**
 * Live smoke tests of cloud providers (SPEC §17.44.9 item 3, task VM-822) without zod: the vibem CLI bundle lists them
 * and must not pull in the zod schemas (task 227, VM-1095). `schemas/integration.ts` re-exports them.
 */

/**
 * Cloud providers with a live smoke check: one cheap, read-only authenticated call each (no spend, no writes), run by
 * the master with the owner's **test-account** tokens from the vault under these fixed secret names. `optional`
 * secrets refine the call (a Bitbucket user for Basic auth). Never the owner's main accounts: a smoke secret whose
 * value equals a secret any integration, provider, account or setting uses is refused.
 */
export const LIVE_SMOKE_PROVIDERS = {
  github: { label: 'GitHub', secrets: ['SMOKE_GITHUB_TOKEN'], optional: [] },
  ghcr: { label: 'GitHub Container Registry', secrets: ['SMOKE_GITHUB_TOKEN'], optional: [] },
  gitlab: { label: 'GitLab.com', secrets: ['SMOKE_GITLAB_TOKEN'], optional: [] },
  codeberg: { label: 'Codeberg (Forgejo)', secrets: ['SMOKE_CODEBERG_TOKEN'], optional: [] },
  bitbucket: { label: 'Bitbucket Cloud', secrets: ['SMOKE_BITBUCKET_TOKEN'], optional: ['SMOKE_BITBUCKET_USER'] },
  dockerhub: { label: 'Docker Hub', secrets: ['SMOKE_DOCKERHUB_USER', 'SMOKE_DOCKERHUB_TOKEN'], optional: [] },
  jira: { label: 'Jira Cloud', secrets: ['SMOKE_JIRA_SITE', 'SMOKE_JIRA_EMAIL', 'SMOKE_JIRA_TOKEN'], optional: [] },
  slack: { label: 'Slack', secrets: ['SMOKE_SLACK_TOKEN'], optional: [] },
  discord: { label: 'Discord', secrets: ['SMOKE_DISCORD_BOT_TOKEN'], optional: [] },
  telegram: { label: 'Telegram', secrets: ['SMOKE_TELEGRAM_BOT_TOKEN'], optional: [] },
  gemini: { label: 'Gemini API', secrets: ['SMOKE_GEMINI_API_KEY'], optional: [] },
  openrouter: { label: 'OpenRouter', secrets: ['SMOKE_OPENROUTER_API_KEY'], optional: [] },
} as const satisfies Record<string, { label: string; secrets: readonly string[]; optional: readonly string[] }>;
export type LiveSmokeProvider = keyof typeof LIVE_SMOKE_PROVIDERS;
export const LIVE_SMOKE_PROVIDER_IDS = Object.keys(LIVE_SMOKE_PROVIDERS) as LiveSmokeProvider[];
/**
 * Paid APIs (task VM-861): their smoke check runs only while the test account's spend stays below
 * `integrations.smoke_spend_cap_usd.<provider>`.
 */
export const LIVE_SMOKE_PAID = ['gemini', 'openrouter'] as const satisfies readonly LiveSmokeProvider[];
export type LiveSmokePaidProvider = (typeof LIVE_SMOKE_PAID)[number];
