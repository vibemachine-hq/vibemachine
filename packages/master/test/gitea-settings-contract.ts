/** What the settings contract (VM-3190) changes at Gitea and Forgejo, which have the same settings. */
import type { HostSettings } from './repo-settings-contract.js';

export const GITEA_LIKE_SETTINGS: HostSettings = {
  unsupported: [
    'discussions',
    'ci_allowed_actions',
    'ci_allow_host_actions',
    'ci_allow_verified_actions',
    'ci_allowed_patterns',
    'ci_token_permissions',
    'ci_may_approve_pull_requests',
    'rulesets',
  ],
  changes: {
    description: 'Settings contract',
    homepage: 'https://shop.example.com',
    topics: ['alpha', 'beta'],
    // The test's organisation is private: so far a repo of it can be opened.
    visibility: 'internal',
    issues: false,
    wiki: false,
    merge_commit: false,
    squash_merge: false,
    rebase_merge: false,
    delete_branch_on_merge: true,
    ci_enabled: false,
  },
  refused: { changes: { visibility: 'public' }, setting: 'visibility', reason: /it can be 'private' or 'internal'/ },
};
