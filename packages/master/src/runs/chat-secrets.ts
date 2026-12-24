/**
 * The secret widget (task VM-995, SPEC §10 "Chat requests"): a controller or chat session asks for a secret with a
 * `secret` chat request; the owner pastes or uploads a value, lets the master generate an SSH key pair, or picks an
 * existing vault secret. The value goes into the vault and nowhere else — the session gets only
 * `{name, scope, type, project?, public_key?}`, the request stores only that, and events and notifications carry only
 * the name.
 *
 * Order (see {@link ChatSecrets.prepare}): everything is checked (and a key pair generated) first, the name is
 * delivered to the session, and only then the value stored — so a delivery that fails leaves no orphan secret behind
 * and the owner can simply submit again.
 */
import { generateKeyPairSync } from 'node:crypto';
import type {
  ChatRequestSecretAnswer,
  ChatRequestSecretInput,
  ChatRequestSecretSpec,
  Project,
  Run,
} from '@vibem/shared';
import { openSshPrivateKey } from '@vibem/node';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { isDeployKeySecret, publicKeyOf } from '../git/ssh.js';
import { isWebhookSecret } from '../webhooks/git.js';
import { ANSWER_KEY_SECRET } from '../push/answer-links.js';
import { VAPID_SECRET } from '../push/service.js';
import type { SecretVault } from '../secrets/vault.js';

/** Names the master generates and owns itself (push keys; deploy keys by prefix): never created from a chat. */
const SYSTEM_SECRETS: ReadonlySet<string> = new Set([ANSWER_KEY_SECRET, VAPID_SECRET]);

export interface ChatSecretsDeps {
  vault: Pick<SecretVault, 'get' | 'put'>;
  repos: Pick<Repositories, 'projects'>;
  events?: Pick<EventBus, 'publish'>;
  /** Names of system secrets refused as targets (default: deploy keys, webhook secrets and the master's push keys). */
  isSystem?: (name: string) => boolean;
}

/** A checked submit: the answer the session gets and the write that stores the value (none for an existing secret). */
export interface PreparedSecret {
  answer: ChatRequestSecretAnswer;
  /** Stores the value; called after the answer reached the session. */
  store?: () => void;
}

export class ChatSecrets {
  constructor(private readonly deps: ChatSecretsDeps) {}

  /**
   * At request time: the spec's project is resolved to its slug (the global controller must name one for `project`
   * scope). A `global` request keeps the project when there is one, so the owner can still choose project scope.
   */
  checkSpec(spec: ChatRequestSecretSpec, run: Run): ChatRequestSecretSpec {
    if (spec.scope === 'project') return { ...spec, project: this.targetProject(spec, run).slug };
    let project: Project | undefined;
    try {
      project = this.targetProject(spec, run);
    } catch (err) {
      if (spec.project) throw err; // a project named but unknown is a mistake either way
    }
    const { project: _named, ...rest } = spec;
    return project ? { ...rest, project: project.slug } : rest;
  }

  /** Checks the owner's submit and builds the answer; the value is stored by `store()` once the session has it. */
  prepare(spec: ChatRequestSecretSpec, input: ChatRequestSecretInput, run: Run, actor: string): PreparedSecret {
    if (input.source === 'existing') return { answer: this.existing(spec, input.name, run) };
    const scope = input.scope ?? spec.scope;
    const project = scope === 'project' ? this.targetProject(spec, run) : undefined;
    this.refuseSystem(input.name);
    if (this.deps.vault.get(input.name)) {
      throw HttpError.conflict(`secret ${input.name} already exists: pick it as an existing secret or choose a name`, {
        reason: 'secret_exists',
        field: 'name',
      });
    }
    let value: string;
    let public_key: string | undefined;
    let type = spec.type;
    if (input.source === 'generate') {
      const { privateKey } = generateKeyPairSync('ed25519');
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
      const comment = `vibemachine-${input.name.toLowerCase()}`;
      public_key = publicKeyOf(pem, comment).public_key;
      value = openSshPrivateKey(pem, comment);
      type = 'ssh_private_key';
    } else {
      value = input.secret.value;
    }
    const answer: ChatRequestSecretAnswer = {
      name: input.name,
      scope,
      type,
      ...(project ? { project: project.slug } : {}),
      ...(public_key ? { public_key } : {}),
    };
    return {
      answer,
      store: () => {
        this.deps.vault.put({ name: input.name, value, project_ids: project ? [project.id] : [] });
        this.deps.events?.publish({
          type: 'secret.put',
          actor,
          ...(project ? { project_id: project.id } : {}),
          summary: `secret ${input.name} set from a chat request${public_key ? ' (generated SSH key pair)' : ''}`,
          data: { name: input.name, run_id: run.id },
        });
      },
    };
  }

  private existing(spec: ChatRequestSecretSpec, name: string, run: Run): ChatRequestSecretAnswer {
    const meta = this.deps.vault.get(name);
    if (!meta) throw HttpError.notFound(`secret ${name} not found`);
    if (meta.project_ids.length === 0) return { name, scope: 'global', type: spec.type };
    const project = spec.scope === 'project' ? this.targetProject(spec, run) : this.project(run.project_id);
    if (project && meta.project_ids.includes(project.id)) {
      return { name, scope: 'project', type: spec.type, project: project.slug };
    }
    throw HttpError.conflict(`secret ${name} is scoped to other projects${project ? ` than ${project.slug}` : ''}`, {
      reason: 'secret_out_of_scope',
      field: 'name',
    });
  }

  private targetProject(spec: ChatRequestSecretSpec, run: Run): Project {
    const ref = spec.project;
    const project = ref ? this.deps.repos.projects.resolve(ref) : this.project(run.project_id);
    if (!project)
      throw HttpError.badRequest(`project not found: ${String(ref).slice(0, 64)}`, { reason: 'invalid_spec' });
    if (project.internal) {
      throw HttpError.badRequest('a project-scoped secret needs a project: set spec.project (slug)', {
        reason: 'invalid_spec',
      });
    }
    return project;
  }

  private project(id: string): Project | undefined {
    return this.deps.repos.projects.get(id) as Project | undefined;
  }

  private refuseSystem(name: string): void {
    const system =
      this.deps.isSystem ?? ((n: string) => SYSTEM_SECRETS.has(n) || isDeployKeySecret(n) || isWebhookSecret(n));
    if (system(name)) {
      throw HttpError.conflict(`${name} is a secret the master manages itself`, { reason: 'system_secret' });
    }
  }
}
