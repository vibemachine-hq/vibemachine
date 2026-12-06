/**
 * Questions and forms (task VM-996, SPEC §10 "Chat requests"): the master's side of the `questions` and `form` chat
 * request kinds. A questions answer is checked against its questions (options, single choice, required); a form submit
 * field by field (`checkFormInput`) and its pickers against what exists — a node, project, repo, integration or vault
 * secret, stored as its name (never a secret's value). A form's uploads become attachments of the answer message: the
 * normal message path validates them (config `attachments`), saves them in the session workspace and stores them as
 * artifacts of the run, so the session reads them like any attachment the owner sent.
 */
import {
  checkFormInput,
  isPicker,
  questionsAnswerIssues,
  type ChatFormPicker,
  type ChatRequestFormAnswer,
  type ChatRequestFormInput,
  type ChatRequestFormSpec,
  type ChatRequestQuestionsAnswer,
  type ChatRequestQuestionsSpec,
  type MessageAttachment,
  type Project,
  type Run,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { SecretVault } from '../secrets/vault.js';

export interface ChatFormsDeps {
  repos: Pick<Repositories, 'projects' | 'nodes' | 'repos'> & Partial<Pick<Repositories, 'integrations'>>;
  /** Secret pickers check the name exists; without a vault they are refused. */
  vault?: Pick<SecretVault, 'get'>;
}

/** A checked form submit: the answer the session gets and the uploads that go with the answer message. */
export interface PreparedForm {
  answer: ChatRequestFormAnswer;
  attachments: MessageAttachment[];
}

export class ChatForms {
  constructor(private readonly deps: ChatFormsDeps) {}

  /** At request time: a repo picker's project is resolved to its slug (default the session's project). */
  checkFormSpec(spec: ChatRequestFormSpec, run: Run): ChatRequestFormSpec {
    return {
      ...spec,
      fields: spec.fields.map((f) =>
        f.type === 'repo' ? { ...f, project: this.repoProject(f.project, run).slug } : f,
      ),
    };
  }

  /** A questions answer against its questions (empty answers are dropped); 400 invalid_answer with the issues. */
  checkQuestions(spec: ChatRequestQuestionsSpec, answer: ChatRequestQuestionsAnswer): ChatRequestQuestionsAnswer {
    const issues = questionsAnswerIssues(spec, answer);
    if (issues.length) throw invalid(issues);
    return answer;
  }

  /** A form submit: fields checked, pickers resolved to names, uploads named after their field. */
  prepareForm(spec: ChatRequestFormSpec, input: ChatRequestFormInput, run: Run): PreparedForm {
    const checked = checkFormInput(spec, input);
    const issues = [...checked.issues];
    for (const f of spec.fields) {
      const v = checked.values[f.id];
      if (!isPicker(f.type) || typeof v !== 'string') continue;
      const name = this.pick(f.type, v, f.project, run);
      if (name === null) issues.push(`${f.id}: ${f.type} ${v.slice(0, 64)} not found`);
      else checked.values[f.id] = name;
    }
    if (issues.length) throw invalid(issues);
    return { answer: { values: checked.values }, attachments: checked.files.map((f) => f.attachment) };
  }

  /** The name of the picked object, or null when there is none. Ids are accepted too and become names. */
  private pick(type: ChatFormPicker, ref: string, project: string | undefined, run: Run): string | null {
    const { repos } = this.deps;
    switch (type) {
      case 'node':
        return (repos.nodes.getByName(ref) ?? repos.nodes.get(ref))?.name ?? null;
      case 'project': {
        const p = repos.projects.resolve(ref);
        return p && !p.internal ? p.slug : null;
      }
      case 'repo': {
        const p = this.repoProject(project, run);
        const r = repos.repos.getByName(p.id, ref) ?? repos.repos.get(ref);
        return r && r.project_id === p.id ? r.name : null;
      }
      case 'integration': {
        if (!repos.integrations)
          throw HttpError.conflict('this master has no integrations', { reason: 'not_supported' });
        return (repos.integrations.byName(ref) ?? repos.integrations.get(ref))?.name ?? null;
      }
      case 'secret': {
        if (!this.deps.vault) throw HttpError.conflict('this master has no secrets vault', { reason: 'not_supported' });
        return this.deps.vault.get(ref) ? ref : null;
      }
    }
  }

  private repoProject(ref: string | undefined, run: Run): Project {
    const p = (ref ? this.deps.repos.projects.resolve(ref) : this.deps.repos.projects.get(run.project_id)) as
      Project | undefined;
    if (!p) throw HttpError.badRequest(`project not found: ${String(ref).slice(0, 64)}`, { reason: 'invalid_spec' });
    if (p.internal) {
      throw HttpError.badRequest('a repo picker needs a project: set the field project (slug)', {
        reason: 'invalid_spec',
      });
    }
    return p;
  }
}

function invalid(issues: readonly string[]): HttpError {
  return HttpError.badRequest(`invalid answer: ${issues.slice(0, 8).join('; ')}`, {
    reason: 'invalid_answer',
    issues: [...issues],
  });
}
