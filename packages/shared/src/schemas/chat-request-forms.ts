// Questions and forms (task VM-996): two kinds of chat request (VM-994). `questions`: several questions in one window,
// each with options (single or multi choice), a recommended option and an "Other: …" free answer; one submit sends all
// answers, unanswered optional questions are left out. `form`: typed fields (text, number, select, toggle, pickers of
// nodes/projects/repos/integrations/secrets, a file) — files reach the session as attachments of the answer message.
import { z } from 'zod';
import { BodyText, TitleText } from './common.js';
import { MessageAttachment, attachmentFileName } from './attachment.js';
import { named } from './registry.js';

/** Id of a question or field: what the answer is keyed by. */
export const ChatItemId = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, 'lowercase letters, digits and _, starting with a letter (at most 40)');

/** Most questions one window asks, options one question offers, fields one form has. */
export const CHAT_QUESTIONS_MAX = 10;
export const CHAT_QUESTION_OPTIONS_MAX = 12;
export const CHAT_FORM_FIELDS_MAX = 20;
/** Longest free answer ("Other: …", a text field). */
export const CHAT_FREE_ANSWER_MAX = 4000;

const OptionValue = z.string().trim().min(1).max(200);

/** An option: its value (what the answer carries) and an optional one-line explanation under it. */
export const ChatQuestionOption = named(
  'ChatQuestionOption',
  z.union([OptionValue, z.strictObject({ value: OptionValue, description: z.string().trim().max(300).optional() })]),
);
export type ChatQuestionOption = z.infer<typeof ChatQuestionOption>;

/** The value and explanation of an option in either form. */
export function optionOf(o: ChatQuestionOption): { value: string; description?: string } {
  return typeof o === 'string' ? { value: o } : o;
}

export const ChatQuestion = named(
  'ChatQuestion',
  z.strictObject({
    id: ChatItemId,
    /** The question, one line. */
    question: z.string().trim().min(1).max(300),
    /** More context under it (markdown). */
    help: z.string().max(2000).optional(),
    /** The choices; none = a free answer only. */
    options: z.array(ChatQuestionOption).max(CHAT_QUESTION_OPTIONS_MAX).default([]),
    /** Several options may be picked (checkboxes) instead of one. */
    multi: z.boolean().default(false),
    /** The option(s) you recommend: marked and preselected. */
    recommended: z.union([OptionValue, z.array(OptionValue).max(CHAT_QUESTION_OPTIONS_MAX)]).optional(),
    /** Offer "Other: …" with a free answer (default true; always on without options). */
    other: z.boolean().default(true),
    /** The owner must answer it before submitting (default false: unanswered is allowed). */
    required: z.boolean().default(false),
  }),
);
export type ChatQuestion = z.infer<typeof ChatQuestion>;
export type ChatQuestionInput = z.input<typeof ChatQuestion>;

/** The recommended values of a question as a list. */
export function recommendedOf(q: Pick<ChatQuestion, 'recommended'>): string[] {
  return q.recommended === undefined ? [] : Array.isArray(q.recommended) ? q.recommended : [q.recommended];
}

function uniqueIds(items: readonly { id: string }[], ctx: z.RefinementCtx, what: string): void {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    if (seen.has(item.id)) ctx.addIssue({ code: 'custom', path: [what, i, 'id'], message: `duplicate id ${item.id}` });
    seen.add(item.id);
  });
}

/** The spec of a `questions` request (VM-996). */
export const ChatRequestQuestionsSpec = named(
  'ChatRequestQuestionsSpec',
  z
    .strictObject({
      /** One-line window title, e.g. "Deploy setup". */
      title: TitleText,
      /** Context above the questions (markdown). */
      text: BodyText.optional(),
      questions: z.array(ChatQuestion).min(1).max(CHAT_QUESTIONS_MAX),
    })
    .superRefine((spec, ctx) => {
      uniqueIds(spec.questions, ctx, 'questions');
      spec.questions.forEach((q, i) => {
        const values = q.options.map((o) => optionOf(o).value);
        if (new Set(values).size !== values.length) {
          ctx.addIssue({ code: 'custom', path: ['questions', i, 'options'], message: 'duplicate option' });
        }
        const rec = recommendedOf(q);
        for (const r of rec) {
          if (!values.includes(r)) {
            ctx.addIssue({ code: 'custom', path: ['questions', i, 'recommended'], message: `${r} is not an option` });
          }
        }
        if (!q.multi && rec.length > 1) {
          ctx.addIssue({
            code: 'custom',
            path: ['questions', i, 'recommended'],
            message: 'a single-choice question recommends one option',
          });
        }
        if (values.length === 0 && q.other === false) {
          ctx.addIssue({
            code: 'custom',
            path: ['questions', i, 'other'],
            message: 'a question without options needs the free answer',
          });
        }
      });
    }),
);
export type ChatRequestQuestionsSpec = z.infer<typeof ChatRequestQuestionsSpec>;

/** One question's answer: the picked options and/or the free "Other" text. */
export const ChatQuestionAnswer = named(
  'ChatQuestionAnswer',
  z.strictObject({
    selected: z.array(OptionValue).max(CHAT_QUESTION_OPTIONS_MAX).default([]),
    other: z.string().trim().min(1).max(CHAT_FREE_ANSWER_MAX).optional(),
  }),
);
export type ChatQuestionAnswer = z.infer<typeof ChatQuestionAnswer>;

/** The answer of a `questions` request: by question id; unanswered questions are left out. */
export const ChatRequestQuestionsAnswer = named(
  'ChatRequestQuestionsAnswer',
  z.strictObject({ answers: z.record(ChatItemId, ChatQuestionAnswer) }),
);
export type ChatRequestQuestionsAnswer = z.infer<typeof ChatRequestQuestionsAnswer>;

/** What is wrong with an answer against its questions (empty = fine); also drops empty answers in place. */
export function questionsAnswerIssues(spec: ChatRequestQuestionsSpec, answer: ChatRequestQuestionsAnswer): string[] {
  const out: string[] = [];
  const byId = new Map(spec.questions.map((q) => [q.id, q]));
  for (const [id, a] of Object.entries(answer.answers)) {
    const q = byId.get(id);
    if (!q) {
      out.push(`${id}: no such question`);
      continue;
    }
    if (a.selected.length === 0 && a.other === undefined) {
      delete answer.answers[id];
      continue;
    }
    const values = q.options.map((o) => optionOf(o).value);
    for (const s of a.selected) if (!values.includes(s)) out.push(`${id}: ${s} is not an option`);
    if (new Set(a.selected).size !== a.selected.length) out.push(`${id}: an option is picked twice`);
    if (!q.multi && a.selected.length + (a.other === undefined ? 0 : 1) > 1) {
      out.push(`${id}: one answer only (an option or Other)`);
    }
    if (a.other !== undefined && !(q.other || values.length === 0)) out.push(`${id}: no free answer allowed`);
  }
  for (const q of spec.questions) if (q.required && !answer.answers[q.id]) out.push(`${q.id}: an answer is required`);
  return out;
}

/** `Deploy target: blue-green · DB: Other: keep SQLite · 1 unanswered`. */
export function questionsSummary(answer: ChatRequestQuestionsAnswer, spec?: ChatRequestQuestionsSpec): string {
  const ids = spec ? spec.questions.map((q) => q.id) : Object.keys(answer.answers);
  const parts: string[] = [];
  let unanswered = 0;
  for (const id of ids) {
    const a = answer.answers[id];
    if (!a) {
      unanswered++;
      continue;
    }
    const picks = [...a.selected, ...(a.other !== undefined ? [`Other: ${a.other}`] : [])];
    parts.push(`${id}: ${picks.join(', ')}`);
  }
  if (unanswered) parts.push(`${unanswered} unanswered`);
  return parts.join(' · ') || 'no answers';
}

// ── forms ──────────────────────────────────────────────────────────────────

/**
 * Field types of a `form` request. Pickers carry names the session can use with vibem: `node` (node name), `project`
 * (slug), `repo` (repo name of a project), `integration` (integration name), `secret` (an existing vault secret's name —
 * never its value; to create one ask with a `secret` request). `file`: an upload that reaches the session as an
 * attachment of the answer message (saved in its workspace under `attachments/`).
 */
export const CHAT_FORM_FIELD_TYPES = [
  'text',
  'number',
  'select',
  'toggle',
  'node',
  'project',
  'repo',
  'integration',
  'secret',
  'file',
] as const;
export type ChatFormFieldType = (typeof CHAT_FORM_FIELD_TYPES)[number];
/** The picker types: their value is the name of an existing object. */
export const CHAT_FORM_PICKERS = ['node', 'project', 'repo', 'integration', 'secret'] as const;
export type ChatFormPicker = (typeof CHAT_FORM_PICKERS)[number];
export const isPicker = (t: ChatFormFieldType): t is ChatFormPicker =>
  (CHAT_FORM_PICKERS as readonly string[]).includes(t);

const FieldDefault = z.union([z.string().max(CHAT_FREE_ANSWER_MAX), z.number(), z.boolean(), z.array(OptionValue)]);

export const ChatFormField = named(
  'ChatFormField',
  z.strictObject({
    id: ChatItemId,
    /** The field's label, one line. */
    label: z.string().trim().min(1).max(200),
    type: z.enum(CHAT_FORM_FIELD_TYPES),
    /** A hint under the field (markdown). */
    help: z.string().max(1000).optional(),
    /** The owner must fill it (default false; a toggle is always answered). */
    required: z.boolean().default(false),
    placeholder: z.string().max(200).optional(),
    /** Prefilled value: text/number/toggle/picker name, or the option(s) of a select. */
    default: FieldDefault.optional(),
    /** `select`: the options. */
    options: z.array(ChatQuestionOption).max(30).optional(),
    /** `select`: several options may be picked. */
    multi: z.boolean().optional(),
    /** `text`: a multi-line box. */
    multiline: z.boolean().optional(),
    /** `number`: bounds and whether only whole numbers are allowed. */
    min: z.number().optional(),
    max: z.number().optional(),
    integer: z.boolean().optional(),
    /** `repo`: the project (slug) whose repos are offered; default the session's project. */
    project: z.string().trim().min(1).max(128).optional(),
    /** `file`: accepted types like the browser's accept attribute (`image/*,.pem`). */
    accept: z.string().max(200).optional(),
  }),
);
export type ChatFormField = z.infer<typeof ChatFormField>;
export type ChatFormFieldInput = z.input<typeof ChatFormField>;

/** The spec of a `form` request (VM-996). */
export const ChatRequestFormSpec = named(
  'ChatRequestFormSpec',
  z
    .strictObject({
      title: TitleText,
      text: BodyText.optional(),
      fields: z.array(ChatFormField).min(1).max(CHAT_FORM_FIELDS_MAX),
      /** The submit button's label (default "Submit"). */
      submit_label: z.string().trim().min(1).max(40).optional(),
    })
    .superRefine((spec, ctx) => {
      uniqueIds(spec.fields, ctx, 'fields');
      spec.fields.forEach((f, i) => {
        const at = (key: string, message: string) =>
          ctx.addIssue({ code: 'custom', path: ['fields', i, key], message });
        if (f.type === 'select' && !f.options?.length) at('options', 'a select needs options');
        if (f.type !== 'select' && (f.options || f.multi !== undefined)) at('options', 'only a select has options');
        if (f.type !== 'number' && (f.min !== undefined || f.max !== undefined || f.integer !== undefined)) {
          at('min', 'only a number has min, max and integer');
        }
        if (f.min !== undefined && f.max !== undefined && f.min > f.max) at('min', 'min is above max');
        if (f.type !== 'repo' && f.project !== undefined) at('project', 'only a repo picker has a project');
        if (f.type !== 'file' && f.accept !== undefined) at('accept', 'only a file field has accept');
        if (f.type !== 'text' && f.multiline !== undefined) at('multiline', 'only a text field is multiline');
        if (f.type === 'file' && f.default !== undefined) at('default', 'a file field has no default');
        if (f.default !== undefined && f.type !== 'file') {
          const d = f.default;
          const ok =
            f.type === 'number'
              ? typeof d === 'number'
              : f.type === 'toggle'
                ? typeof d === 'boolean'
                : f.type === 'select'
                  ? (typeof d === 'string' || Array.isArray(d)) &&
                    (Array.isArray(d) ? d : [d]).every((v) => f.options?.some((o) => optionOf(o).value === v))
                  : typeof d === 'string';
          if (!ok) at('default', `default does not fit a ${f.type} field`);
        }
      });
    }),
);
export type ChatRequestFormSpec = z.infer<typeof ChatRequestFormSpec>;

/** A file field's value in the answer the session gets: the file arrived as an attachment of the answer message. */
export const ChatFormFile = named(
  'ChatFormFile',
  z.strictObject({
    /** The owner's file name. */
    name: z.string(),
    mime: z.string(),
    size: z.int().min(0),
    /** The attachment's name: its workspace path (`attachments/<date>/<time>-<attachment>`) ends with it. */
    attachment: z.string(),
  }),
);
export type ChatFormFile = z.infer<typeof ChatFormFile>;

/** A field's value: text, number, toggle, picked name(s), select option(s), or a file. */
export const ChatFormValue = z.union([
  z.string().max(CHAT_FREE_ANSWER_MAX),
  z.number(),
  z.boolean(),
  z.array(OptionValue).max(30),
  ChatFormFile,
]);
export type ChatFormValue = z.infer<typeof ChatFormValue>;

/** The answer of a `form` request the session gets: by field id; empty optional fields are left out. */
export const ChatRequestFormAnswer = named(
  'ChatRequestFormAnswer',
  z.strictObject({ values: z.record(ChatItemId, ChatFormValue) }),
);
export type ChatRequestFormAnswer = z.infer<typeof ChatRequestFormAnswer>;

/**
 * What the owner submits for a `form`: the values without files, and each file field's upload (name, mime, base64)
 * under `files`. The master turns uploads into attachments of the answer message and {@link ChatFormFile} values.
 */
export const ChatRequestFormInput = named(
  'ChatRequestFormInput',
  z.strictObject({
    values: z.record(
      ChatItemId,
      z.union([z.string().max(CHAT_FREE_ANSWER_MAX), z.number(), z.boolean(), z.array(OptionValue).max(30)]),
    ),
    files: z.record(ChatItemId, MessageAttachment).optional(),
  }),
);
export type ChatRequestFormInput = z.infer<typeof ChatRequestFormInput>;

/** The attachment name of a file field's upload: `<field id>-<file name>` (sanitized like every attachment). */
export const formAttachmentName = (fieldId: string, fileName: string): string =>
  attachmentFileName(`${fieldId}-${attachmentFileName(fileName)}`);

/**
 * Checks a form submit against its spec, field by field (types, required, options, bounds) and returns the values the
 * session gets (files as {@link ChatFormFile}, empty optional fields left out) or the issues. Pickers are only checked
 * for shape here; the master checks the names exist.
 */
export function checkFormInput(
  spec: ChatRequestFormSpec,
  input: ChatRequestFormInput,
): {
  values: Record<string, ChatFormValue>;
  files: { field: string; attachment: MessageAttachment }[];
  issues: string[];
} {
  const issues: string[] = [];
  const values: Record<string, ChatFormValue> = {};
  const files: { field: string; attachment: MessageAttachment }[] = [];
  const known = new Set(spec.fields.map((f) => f.id));
  for (const id of [...Object.keys(input.values), ...Object.keys(input.files ?? {})]) {
    if (!known.has(id)) issues.push(`${id}: no such field`);
  }
  for (const f of spec.fields) {
    const raw = input.values[f.id];
    const bad = (why: string) => issues.push(`${f.id}: ${why}`);
    if (f.type === 'file') {
      if (raw !== undefined) bad('a file goes under files');
      const upload = input.files?.[f.id];
      if (!upload) {
        if (f.required) bad('a file is required');
        continue;
      }
      const attachment = formAttachmentName(f.id, upload.name);
      const data = upload.data ?? '';
      const size = Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
      files.push({ field: f.id, attachment: { ...upload, name: attachment } });
      values[f.id] = { name: upload.name, mime: upload.mime || 'application/octet-stream', size, attachment };
      continue;
    }
    if (input.files?.[f.id]) bad('only a file field takes a file');
    const empty =
      raw === undefined || (typeof raw === 'string' && raw.trim() === '') || (Array.isArray(raw) && raw.length === 0);
    if (empty) {
      if (f.type === 'toggle') values[f.id] = false;
      else if (f.required) bad('a value is required');
      continue;
    }
    switch (f.type) {
      case 'number': {
        const n = typeof raw === 'string' ? Number(raw.trim()) : raw;
        if (typeof n !== 'number' || !Number.isFinite(n)) {
          bad('not a number');
          break;
        }
        if (f.integer && !Number.isInteger(n)) bad('a whole number is expected');
        if (f.min !== undefined && n < f.min) bad(`at least ${f.min}`);
        if (f.max !== undefined && n > f.max) bad(`at most ${f.max}`);
        values[f.id] = n;
        break;
      }
      case 'toggle':
        if (typeof raw !== 'boolean') bad('true or false expected');
        else values[f.id] = raw;
        break;
      case 'select': {
        const picked = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : null;
        if (!picked) {
          bad('an option is expected');
          break;
        }
        const opts = (f.options ?? []).map((o) => optionOf(o).value);
        for (const p of picked) if (!opts.includes(p)) bad(`${p} is not an option`);
        if (!f.multi && picked.length > 1) bad('one option only');
        values[f.id] = f.multi ? picked : picked[0]!;
        break;
      }
      default: {
        if (typeof raw !== 'string') {
          bad('text expected');
          break;
        }
        values[f.id] = f.type === 'text' && f.multiline ? raw : raw.trim();
      }
    }
  }
  return { values, files, issues };
}

/** `Host: web-1 · Port: 22 · Key file: id.pub (attached)`, labels from the spec when there is one. */
export function formSummary(answer: ChatRequestFormAnswer, spec?: ChatRequestFormSpec): string {
  return (
    formAnswerLines(answer, spec)
      .map((l) => `${l.label}: ${l.value}`)
      .join(' · ') || 'no values'
  );
}

/** A form's values one per field, labelled from the spec (ids without it); files by name (VM-1150). */
export function formAnswerLines(
  answer: ChatRequestFormAnswer,
  spec?: ChatRequestFormSpec,
): { label: string; value: string }[] {
  const label = new Map(spec?.fields.map((f) => [f.id, f.label]) ?? []);
  return Object.entries(answer.values).map(([id, v]) => {
    const shown =
      typeof v === 'object' && !Array.isArray(v)
        ? `${v.name} (attached)`
        : Array.isArray(v)
          ? v.join(', ')
          : typeof v === 'boolean'
            ? v
              ? 'yes'
              : 'no'
            : String(v);
    return { label: label.get(id) ?? id, value: shown };
  });
}
