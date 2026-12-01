/**
 * Container registry test (task VM-206, SPEC §17.40): `POST /registry/test` asks a node to log in to the effective
 * registry, push a tiny image and pull it back. The result lists the three steps and a verdict; it never carries a
 * credential.
 */
import { z } from 'zod';
import { REGISTRY_KINDS } from '../config/schema.js';
import { named } from './registry.js';

export const REGISTRY_TEST_STEPS = ['login', 'push', 'pull'] as const;
export type RegistryTestStep = (typeof REGISTRY_TEST_STEPS)[number];

/** ok · login_failed (credentials refused) · push_denied (no write access) · unreachable · failed (anything else). */
export const REGISTRY_TEST_VERDICTS = ['ok', 'login_failed', 'push_denied', 'unreachable', 'failed'] as const;
export type RegistryTestVerdict = (typeof REGISTRY_TEST_VERDICTS)[number];

export const RegistryTestStepResult = named(
  'RegistryTestStepResult',
  z.object({
    step: z.enum(REGISTRY_TEST_STEPS),
    /** ok, failed, or skipped after an earlier failure. */
    status: z.enum(['ok', 'failed', 'skipped']),
    ms: z.int().min(0).nullable(),
    /** What went wrong (the tool's message, credentials removed); null when ok or skipped. */
    error: z.string().max(2000).nullable(),
  }),
);
export type RegistryTestStepResult = z.infer<typeof RegistryTestStepResult>;

/** What a node reports for `registry.test` (protocol 29). */
export const NodeRegistryTestResult = z.object({
  verdict: z.enum(REGISTRY_TEST_VERDICTS),
  steps: z.array(RegistryTestStepResult).max(3),
});
export type NodeRegistryTestResult = z.infer<typeof NodeRegistryTestResult>;

/** `POST /registry/test`: the effective registry of a project (or the platform's), through a node. */
export const RegistryTestRequest = named(
  'RegistryTestRequest',
  z.strictObject({
    /** Project id or slug: test its effective registry (project override); absent = the platform setting. */
    project: z.string().min(1).max(100).optional(),
    /** Node id or name to test through; absent = the first connected node (the master's own first). */
    node: z.string().min(1).max(100).optional(),
  }),
);
export type RegistryTestRequest = z.infer<typeof RegistryTestRequest>;

export const RegistryTestResult = named(
  'RegistryTestResult',
  z.object({
    verdict: z.enum(REGISTRY_TEST_VERDICTS),
    steps: z.array(RegistryTestStepResult),
    kind: z.enum(REGISTRY_KINDS),
    /** Registry host, e.g. `gitea.example.com` or `ghcr.io`. */
    registry: z.string(),
    /** The test image, e.g. `gitea.example.com/vibemachine/vibem-registry-test:latest`. */
    image: z.string(),
    username: z.string(),
    /** Where the effective setting comes from. */
    source: z.enum(['default', 'global', 'project']),
    node_id: z.string(),
    node_name: z.string(),
    at: z.string(),
    ms: z.int().min(0),
  }),
);
export type RegistryTestResult = z.infer<typeof RegistryTestResult>;
