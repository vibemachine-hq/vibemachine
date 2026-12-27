/** Query keys of the secrets and API tokens, apart from their pages, so using one does not load a page (VM-3085). */

export const SECRETS_KEY = ['secrets', 'list'] as const;

export const TOKENS_KEY = ['tokens', 'list'] as const;
