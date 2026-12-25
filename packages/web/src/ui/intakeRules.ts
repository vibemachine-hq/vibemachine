// The issue intake rules in words (VM-2803): the parts of the rule editor's lines, and the whole list as one text.
import type { IssueIntakeRule, IssueTrustLevel } from '@vibem/shared';

/** Who files the issue, as the start of a rule's sentence. */
export const INTAKE_WHO: Record<IssueTrustLevel, string> = {
  owner: 'The repo owner',
  collaborator: 'Collaborators',
  contributor: 'Past contributors',
  anyone: 'Everyone',
};
/** What happens, as its end; `auto` in two: where the task goes is part of the choice. */
export const INTAKE_THEN = {
  backlog: 'becomes a task at once',
  ready: 'becomes a ready task',
  confirm: 'you are asked first',
  ignore: 'is ignored',
};
export type IntakeThen = keyof typeof INTAKE_THEN;
export const intakeThen = (r: IssueIntakeRule): IntakeThen => (r.mode === 'auto' ? (r.status ?? 'backlog') : r.mode);

/** The further conditions of a rule, set as JSON only; null = none. */
export function intakeOnly(r: IssueIntakeRule): string | null {
  const parts = [
    r.labels?.length ? `with the label ${r.labels.join(' or ')}` : '',
    r.repos?.length ? `in ${r.repos.join(' or ')}` : '',
    r.trust === 'contributor' && (r.min_merged_prs ?? 1) > 1 ? `from ${r.min_merged_prs} merged pull requests` : '',
  ].filter(Boolean);
  return parts.length ? `Only ${parts.join(', ')}` : null;
}

/** A rule for everybody without a further condition: the rules after it never match. */
export const intakeCatchAll = (r: IssueIntakeRule) => r.trust === 'anyone' && !intakeOnly(r);

/** Who a rule is for: after another rule, everyone is everyone else. */
export const intakeWho = (r: IssueIntakeRule, i: number): string =>
  i > 0 && r.trust === 'anyone' ? 'Everyone else' : INTAKE_WHO[r.trust];

/** The list as text (`Collaborators: becomes a task at once; Everyone else: …`); null = not a list of rules. */
export function intakeText(v: unknown): string | null {
  if (!Array.isArray(v) || !v.every((r) => r && typeof r === 'object' && r.trust in INTAKE_WHO && 'mode' in r)) {
    return null;
  }
  const rules = v as IssueIntakeRule[];
  if (!rules.length) return 'no rule';
  return rules
    .map((r, i) => {
      const only = intakeOnly(r);
      return `${intakeWho(r, i)}: ${INTAKE_THEN[intakeThen(r)]}${only ? ` (${only.replace(/^Only/, 'only')})` : ''}`;
    })
    .join('; ');
}
