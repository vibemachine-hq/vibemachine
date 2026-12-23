// The form window (task VM-996): a controller or chat session asks for typed values — text, number, select, toggle,
// pickers of nodes, projects, repos, integrations and existing secrets (names only), and files (a screenshot, a config).
// One submit sends everything; the master checks it, resolves the pickers and delivers files as attachments of the
// answer message (saved in the session's workspace).
import {
  isPicker,
  optionOf,
  type ChatFormField,
  type ChatFormPicker,
  type ChatRequest,
  type ChatRequestFormAnswer,
  type ChatRequestFormSpec,
  type Integration,
  type MessageAttachment,
  type Node,
  type Project,
  type Repo,
} from '@vibem/shared';
import { useQuery } from '@tanstack/react-query';
import { FileText, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { AREA, Button, INPUT, Toggle } from '../pages/controls.js';
import { DEFAULT_ATTACHMENT_LIMITS, formatSize, prepareFile, type AttachmentLimits } from '../ui/attachmentsModel.js';
import { useSecrets } from '../ui/SecretField.js';
import { useGlobalEffectiveConfig } from '../ui/slots.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';
import { keepFiles, readFiles, useRequestDraft } from './requestDraft.js';

/** A field's value in the window: text (text, number, select, pickers), picked options or a toggle. */
export type FormFieldValue = string | string[] | boolean;
/** A chosen file, ready to send. */
export type FormFile = MessageAttachment & { size: number };

/** The window's starting values: the spec's defaults, toggles off, multi-selects empty. */
export function initialForm(spec: ChatRequestFormSpec): Record<string, FormFieldValue> {
  const out: Record<string, FormFieldValue> = {};
  for (const f of spec.fields) {
    if (f.type === 'file') continue;
    const d = f.default;
    if (f.type === 'toggle') out[f.id] = d === true;
    else if (f.type === 'select' && f.multi) out[f.id] = Array.isArray(d) ? d : typeof d === 'string' ? [d] : [];
    else out[f.id] = d === undefined ? '' : Array.isArray(d) ? (d[0] ?? '') : String(d);
  }
  return out;
}

const filled = (v: FormFieldValue | undefined) =>
  typeof v === 'boolean' || (Array.isArray(v) ? v.length > 0 : !!v?.trim());

/** Required fields still empty. */
export function missingFields(
  spec: ChatRequestFormSpec,
  values: Record<string, FormFieldValue>,
  files: Record<string, FormFile | undefined>,
): ChatFormField[] {
  return spec.fields.filter((f) => f.required && (f.type === 'file' ? !files[f.id] : !filled(values[f.id])));
}

/** The body the window submits: filled values (numbers as numbers) and the chosen files under `files`. */
export function formAnswerBody(
  spec: ChatRequestFormSpec,
  values: Record<string, FormFieldValue>,
  files: Record<string, FormFile | undefined>,
): { values: Record<string, string | number | boolean | string[]>; files?: Record<string, MessageAttachment> } {
  const outValues: Record<string, string | number | boolean | string[]> = {};
  const outFiles: Record<string, MessageAttachment> = {};
  for (const f of spec.fields) {
    if (f.type === 'file') {
      const file = files[f.id];
      if (file) outFiles[f.id] = { name: file.name, mime: file.mime ?? '', data: file.data };
      continue;
    }
    const v = values[f.id];
    if (v === undefined || !filled(v)) continue;
    if (f.type === 'number' && typeof v === 'string' && Number.isFinite(Number(v.trim()))) {
      outValues[f.id] = Number(v.trim());
    } else outValues[f.id] = v;
  }
  return { values: outValues, ...(Object.keys(outFiles).length ? { files: outFiles } : {}) };
}

export function FormRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestFormSpec;
  if (request.state !== 'pending') {
    const answer = request.answer as ChatRequestFormAnswer | null;
    return (
      <ChatRequestDone request={request} title={spec.title}>
        {answer ? <AnsweredValues spec={spec} answer={answer} /> : null}
      </ChatRequestDone>
    );
  }
  return <PendingForm request={request} spec={spec} />;
}

function shownValue(v: ChatRequestFormAnswer['values'][string]): string {
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (typeof v === 'object') return `${v.name} (${formatSize(v.size)}, attached)`;
  return String(v);
}

function AnsweredValues({ spec, answer }: { spec: ChatRequestFormSpec; answer: ChatRequestFormAnswer }) {
  const rows = spec.fields.filter((f) => answer.values[f.id] !== undefined);
  if (!rows.length) return null;
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5" aria-label="Values">
      {rows.map((f) => (
        <li key={f.id} className="min-w-0 [overflow-wrap:anywhere]">
          <span className="text-tx3">{`${f.label}: `}</span>
          <span className="text-tx">{shownValue(answer.values[f.id]!)}</span>
        </li>
      ))}
    </ul>
  );
}

function PendingForm({ request, spec }: { request: ChatRequest; spec: ChatRequestFormSpec }) {
  const { answer, dismiss, busy, error } = useRequestActions(request);
  // `fileFields`: the fields whose chosen file is kept too (apart from the text, see requestDraft.ts).
  const [{ values, fileFields }, setDraft] = useRequestDraft(request.id, () => ({
    values: initialForm(spec),
    fileFields: [] as string[],
  }));
  const [files, setFiles] = useState<Record<string, FormFile | undefined>>({});
  // Kept files load first: a file chosen before them would replace the kept ones.
  const [loading, setLoading] = useState(fileFields.length > 0);
  useEffect(() => {
    if (!loading) return;
    let gone = false;
    void readFiles(request.id).then((saved) => {
      if (gone) return;
      setFiles(saved);
      setLoading(false);
    });
    return () => {
      gone = true;
    };
  }, [request.id, loading]);
  const setFile = (id: string, file: FormFile | undefined) => {
    const next = { ...files, [id]: file };
    setFiles(next);
    setDraft((s) => ({ ...s, fileFields: Object.keys(next).filter((k) => next[k]) }));
    void keepFiles(request.id, next);
  };
  const missing = missingFields(spec, values, files);
  const submit = () => {
    if (!busy && missing.length === 0) answer.mutate(formAnswerBody(spec, values, files));
  };
  return (
    <RequestShell
      request={request}
      title={spec.title}
      icon={<SlidersHorizontal size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      <form
        className="mt-2 flex min-w-0 flex-col gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {spec.fields.map((f) => (
          <FormField
            key={f.id}
            field={f}
            value={values[f.id]}
            file={files[f.id]}
            disabled={busy || (loading && f.type === 'file')}
            onChange={(v) => setDraft((s) => ({ ...s, values: { ...s.values, [f.id]: v } }))}
            onFile={(file) => setFile(f.id, file)}
          />
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={busy || missing.length > 0}>
            {spec.submit_label ?? 'Submit'}
          </Button>
          <Button
            disabled={busy}
            onClick={() => dismiss.mutate()}
            title="Dismiss: the session is told you did not answer"
          >
            Dismiss
          </Button>
          {missing.length ? (
            <span className="min-w-0 text-[12px] text-tx3 [overflow-wrap:anywhere]" aria-live="polite">
              {`Required: ${missing.map((f) => f.label).join(', ')}`}
            </span>
          ) : null}
          {error ? (
            <span role="alert" className="min-w-0 text-[12px] text-red [overflow-wrap:anywhere]">
              {errorMessage(error)}
            </span>
          ) : null}
        </div>
      </form>
    </RequestShell>
  );
}

function FormField({
  field: f,
  value,
  file,
  disabled,
  onChange,
  onFile,
}: {
  field: ChatFormField;
  value: FormFieldValue | undefined;
  file: FormFile | undefined;
  disabled: boolean;
  onChange: (v: FormFieldValue) => void;
  onFile: (f: FormFile | undefined) => void;
}) {
  const id = useId();
  const label = (
    <span className="text-[12px] text-tx2 [overflow-wrap:anywhere]">
      {f.label}
      {f.required ? <span className="ml-1 text-tx3">(required)</span> : null}
    </span>
  );
  const help = f.help ? <Markdown text={f.help} className="text-[12px] text-tx3" /> : null;
  if (f.type === 'toggle') {
    return (
      <div className="flex min-w-0 flex-col gap-0.5" data-field={f.id}>
        <div className="flex min-w-0 items-center gap-2">
          <Toggle on={value === true} label={f.label} disabled={disabled} onChange={onChange} />
          {label}
        </div>
        {help}
      </div>
    );
  }
  if (f.type === 'select' && f.multi) {
    const picked = Array.isArray(value) ? value : [];
    return (
      <fieldset className="flex min-w-0 flex-col gap-0.5 border-0 p-0" data-field={f.id}>
        <legend className="mb-0.5">{label}</legend>
        {(f.options ?? []).map((o) => {
          const { value: v, description } = optionOf(o);
          return (
            <label
              key={v}
              className="flex min-w-0 cursor-pointer items-start gap-2 text-[13px] max-md:min-h-11 max-md:items-center"
            >
              <input
                type="checkbox"
                className="mt-0.5 shrink-0 accent-[var(--ac)] max-md:mt-0"
                checked={picked.includes(v)}
                disabled={disabled}
                onChange={(e) => onChange(e.target.checked ? [...picked, v] : picked.filter((x) => x !== v))}
              />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {v}
                {description ? <span className="block text-[12px] text-tx3">{description}</span> : null}
              </span>
            </label>
          );
        })}
        {help}
      </fieldset>
    );
  }
  const text = typeof value === 'string' ? value : '';
  let control;
  if (f.type === 'file') {
    control = <FileInput id={id} field={f} file={file} disabled={disabled} onFile={onFile} />;
  } else if (f.type === 'select') {
    control = (
      <select id={id} className={INPUT} value={text} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">{f.required ? 'Choose…' : '—'}</option>
        {(f.options ?? []).map((o) => {
          const { value: v } = optionOf(o);
          return (
            <option key={v} value={v}>
              {v}
            </option>
          );
        })}
      </select>
    );
  } else if (isPicker(f.type)) {
    control = <PickerSelect id={id} type={f.type} field={f} value={text} disabled={disabled} onChange={onChange} />;
  } else if (f.type === 'text' && f.multiline) {
    control = (
      <textarea
        id={id}
        className={AREA}
        rows={3}
        maxLength={4000}
        placeholder={f.placeholder}
        value={text}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  } else {
    control = (
      <input
        id={id}
        className={INPUT}
        type={f.type === 'number' ? 'number' : 'text'}
        inputMode={f.type === 'number' ? (f.integer ? 'numeric' : 'decimal') : undefined}
        min={f.min}
        max={f.max}
        step={f.type === 'number' ? (f.integer ? 1 : 'any') : undefined}
        maxLength={f.type === 'text' ? 4000 : undefined}
        placeholder={f.placeholder}
        value={text}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1" data-field={f.id}>
      <label htmlFor={id}>{label}</label>
      {control}
      {help}
    </div>
  );
}

/** The names a picker offers, loaded when the window shows; null while loading or when the list failed. */
function usePickerOptions(
  type: ChatFormPicker,
  project: string | undefined,
): { names: string[] | null; error: boolean } {
  const secrets = useSecrets(type === 'secret');
  const list = useQuery({
    queryKey: ['chat-request-picker', type, project ?? null],
    enabled: type !== 'secret',
    queryFn: async (): Promise<string[]> => {
      switch (type) {
        case 'node':
          return ((await api.ops.listNodes({ query: { limit: 100 } })).items as Node[]).map((n) => n.name);
        case 'project':
          return ((await api.ops.listProjects({ query: { limit: 200 } })).items as Project[])
            .filter((p) => !p.internal)
            .map((p) => p.slug);
        case 'repo':
          return (
            (await api.ops.listRepos({ params: { id: project ?? '' }, query: { limit: 100 } as never })).items as Repo[]
          ).map((r) => r.name);
        case 'integration':
          return ((await api.ops.listIntegrations({ query: { limit: 200 } as never })).items as Integration[]).map(
            (i) => i.name,
          );
        default:
          return [];
      }
    },
  });
  if (type === 'secret') return { names: secrets.data?.map((s) => s.name) ?? null, error: secrets.isError };
  return { names: list.data ?? null, error: list.isError };
}

const PICKER_NOUN: Record<ChatFormPicker, string> = {
  node: 'node',
  project: 'project',
  repo: 'repo',
  integration: 'integration',
  secret: 'secret',
};

/** A select of existing names; when the list cannot be loaded (or is empty), a text field for the name. */
function PickerSelect({
  id,
  type,
  field,
  value,
  disabled,
  onChange,
}: {
  id: string;
  type: ChatFormPicker;
  field: ChatFormField;
  value: string;
  disabled: boolean;
  onChange: (v: string) => void;
}) {
  const { names, error } = usePickerOptions(type, field.project);
  if (error || (names && names.length === 0)) {
    return (
      <>
        <input
          id={id}
          className={`${INPUT} font-mono`}
          placeholder={field.placeholder ?? `${PICKER_NOUN[type]} name`}
          value={value}
          disabled={disabled}
          spellCheck={false}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="text-[12px] text-tx3">
          {error
            ? `The ${PICKER_NOUN[type]} list could not be loaded: type the name.`
            : `No ${PICKER_NOUN[type]}s yet.`}
        </span>
      </>
    );
  }
  const options = names && value && !names.includes(value) ? [value, ...names] : (names ?? (value ? [value] : []));
  return (
    <select
      id={id}
      className={`${INPUT} font-mono`}
      value={value}
      disabled={disabled || !names}
      onChange={(e) => onChange(e.target.value)}
      aria-busy={!names}
    >
      <option value="">{names ? `Choose a ${PICKER_NOUN[type]}…` : 'Loading…'}</option>
      {options.map((n) => (
        <option key={n} value={n}>
          {n}
        </option>
      ))}
    </select>
  );
}

/** A file or screenshot: images are downscaled like composer attachments; the chosen file shows with its size. */
function FileInput({
  id,
  field,
  file,
  disabled,
  onFile,
}: {
  id: string;
  field: ChatFormField;
  file: FormFile | undefined;
  disabled: boolean;
  onFile: (f: FormFile | undefined) => void;
}) {
  const effective = useGlobalEffectiveConfig().data as { attachments?: Partial<AttachmentLimits> } | undefined;
  const limits = useMemo(() => ({ ...DEFAULT_ATTACHMENT_LIMITS, ...effective?.attachments }), [effective]);
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  if (file) {
    return (
      <span className="flex min-w-0 items-center gap-1.5 rounded-md border border-bd bg-s2 px-2 py-1 text-[13px]">
        <FileText size={14} className="shrink-0 text-tx3" aria-hidden="true" />
        <span className="min-w-0 truncate" title={file.name}>
          {file.name}
        </span>
        <span className="shrink-0 text-[12px] text-tx3">{formatSize(file.size)}</span>
        <span className="flex-1" />
        <button
          type="button"
          className="grid size-7 shrink-0 place-items-center rounded text-tx3 hover:bg-s3 hover:text-tx max-md:size-11"
          aria-label={`Remove ${file.name}`}
          disabled={disabled}
          onClick={() => onFile(undefined)}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </span>
    );
  }
  return (
    <>
      <input
        id={id}
        type="file"
        className="min-w-0 text-[13px] text-tx2 file:mr-2 file:rounded-md file:border file:border-bd file:bg-s2 file:px-2.5 file:py-1 file:text-[12px] file:text-tx hover:file:bg-s3 max-md:file:min-h-11"
        accept={field.accept}
        disabled={disabled || reading}
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          if (!chosen) return;
          setProblem(null);
          setReading(true);
          prepareFile(chosen, limits).then(
            (d) => {
              setReading(false);
              onFile({ name: d.name, mime: d.mime, data: d.data, size: d.size });
            },
            (err: unknown) => {
              setReading(false);
              setProblem(err instanceof Error ? err.message : String(err));
            },
          );
        }}
      />
      {problem ? (
        <span role="alert" className="text-[12px] text-red [overflow-wrap:anywhere]">
          {problem}
        </span>
      ) : null}
    </>
  );
}
