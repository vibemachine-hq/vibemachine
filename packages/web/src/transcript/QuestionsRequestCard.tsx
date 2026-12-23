// The questions window (task VM-996): a controller or chat session asks several questions at once. Each question has
// options (radio for one choice, checkboxes for several), the recommended one marked and preselected, and an
// "Other: …" free answer; questions without options take a free answer only. One submit sends every answer;
// unanswered optional questions are left out.
import {
  optionOf,
  recommendedOf,
  type ChatQuestion,
  type ChatRequest,
  type ChatRequestQuestionsAnswer,
  type ChatRequestQuestionsSpec,
} from '@vibem/shared';
import { ListChecks } from 'lucide-react';
import { useId } from 'react';
import { errorMessage } from '../lib/api.js';
import { AREA, Button, INPUT } from '../pages/controls.js';
import { ChatRequestDone, RequestShell, useRequestActions } from './chatRequestParts.js';
import { Markdown } from './markdown.js';
import { useRequestDraft } from './requestDraft.js';

/** One question's state in the window. */
export interface QuestionState {
  selected: string[];
  /** "Other" is picked (always on for a question without options). */
  otherOn: boolean;
  other: string;
}

/** The window's starting state: recommended options preselected. */
export function initialQuestions(spec: ChatRequestQuestionsSpec): Record<string, QuestionState> {
  return Object.fromEntries(
    spec.questions.map((q) => [
      q.id,
      { selected: recommendedOf(q), otherOn: q.options.length === 0, other: '' } satisfies QuestionState,
    ]),
  );
}

const answered = (s: QuestionState | undefined) => !!s && (s.selected.length > 0 || (s.otherOn && !!s.other.trim()));

/** The answer the window submits: answered questions only, an empty Other left out. */
export function questionsAnswerBody(
  spec: ChatRequestQuestionsSpec,
  state: Record<string, QuestionState>,
): ChatRequestQuestionsAnswer {
  const answers: ChatRequestQuestionsAnswer['answers'] = {};
  for (const q of spec.questions) {
    const s = state[q.id];
    if (!s || !answered(s)) continue;
    const other = s.otherOn ? s.other.trim() : '';
    answers[q.id] = { selected: s.selected, ...(other ? { other } : {}) };
  }
  return { answers };
}

/** Required questions still unanswered. */
export function missingQuestions(spec: ChatRequestQuestionsSpec, state: Record<string, QuestionState>): ChatQuestion[] {
  return spec.questions.filter((q) => q.required && !answered(state[q.id]));
}

export function QuestionsRequestCard({ request }: { request: ChatRequest }) {
  const spec = request.spec as ChatRequestQuestionsSpec;
  if (request.state !== 'pending') {
    const answer = request.answer as ChatRequestQuestionsAnswer | null;
    return (
      <ChatRequestDone request={request} title={spec.title}>
        {answer ? <AnsweredList spec={spec} answer={answer} /> : null}
      </ChatRequestDone>
    );
  }
  return <PendingQuestions request={request} spec={spec} />;
}

/** Under the done line: each question with its answer. */
function AnsweredList({ spec, answer }: { spec: ChatRequestQuestionsSpec; answer: ChatRequestQuestionsAnswer }) {
  return (
    <ul className="mt-0.5 flex flex-col gap-0.5" aria-label="Answers">
      {spec.questions.map((q) => {
        const a = answer.answers[q.id];
        const text = a ? [...a.selected, ...(a.other ? [`Other: ${a.other}`] : [])].join(', ') : 'unanswered';
        return (
          <li key={q.id} className="min-w-0 [overflow-wrap:anywhere]">
            <span className="text-tx3">{`${q.question} `}</span>
            <span className={a ? 'text-tx' : 'text-tx3 italic'}>{text}</span>
          </li>
        );
      })}
    </ul>
  );
}

function PendingQuestions({ request, spec }: { request: ChatRequest; spec: ChatRequestQuestionsSpec }) {
  const { answer, dismiss, busy, error } = useRequestActions(request);
  const [state, setState] = useRequestDraft(request.id, () => initialQuestions(spec));
  const missing = missingQuestions(spec, state);
  const count = spec.questions.filter((q) => answered(state[q.id])).length;
  const set = (id: string, next: QuestionState) => setState((s) => ({ ...s, [id]: next }));
  const submit = () => {
    if (!busy && missing.length === 0) answer.mutate(questionsAnswerBody(spec, state));
  };
  return (
    <RequestShell
      request={request}
      title={spec.title}
      icon={<ListChecks size={13} className="shrink-0 text-ac" aria-hidden="true" />}
    >
      {spec.text ? <Markdown text={spec.text} className="mt-1 text-[13px]" /> : null}
      <form
        className="mt-2 flex min-w-0 flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {spec.questions.map((q, i) => (
          <QuestionField
            key={q.id}
            q={q}
            index={spec.questions.length > 1 ? i + 1 : null}
            state={state[q.id]!}
            disabled={busy}
            onChange={(next) => set(q.id, next)}
          />
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button kind="primary" type="submit" disabled={busy || missing.length > 0}>
            {spec.questions.length > 1 ? 'Submit answers' : 'Submit answer'}
          </Button>
          <Button
            disabled={busy}
            onClick={() => dismiss.mutate()}
            title="Dismiss: the session is told you did not answer"
          >
            Dismiss
          </Button>
          <span className="text-[12px] text-tx3" aria-live="polite">
            {missing.length
              ? `Required: ${missing.map((q) => q.question).join(', ')}`
              : `${count} of ${spec.questions.length} answered`}
          </span>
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

function QuestionField({
  q,
  index,
  state,
  disabled,
  onChange,
}: {
  q: ChatQuestion;
  index: number | null;
  state: QuestionState;
  disabled: boolean;
  onChange: (s: QuestionState) => void;
}) {
  const id = useId();
  const recommended = recommendedOf(q);
  const freeOnly = q.options.length === 0;
  const pick = (value: string, on: boolean) => {
    if (q.multi) {
      onChange({ ...state, selected: on ? [...state.selected, value] : state.selected.filter((v) => v !== value) });
    } else {
      onChange({ ...state, selected: on ? [value] : [], otherOn: false });
    }
  };
  const setOther = (on: boolean, text = state.other) =>
    onChange({ ...state, otherOn: on, other: text, ...(on && !q.multi ? { selected: [] } : {}) });
  const type = q.multi ? 'checkbox' : 'radio';
  return (
    <fieldset className="min-w-0 border-0 p-0" data-question={q.id}>
      <legend className="text-[13px] font-semibold [overflow-wrap:anywhere] text-tx">
        {index !== null ? <span className="text-tx3">{`${index}. `}</span> : null}
        {q.question}
        {q.required ? (
          <span className="ml-1 font-normal text-tx3" title="An answer is required">
            (required)
          </span>
        ) : null}
        {q.multi ? <span className="ml-1 font-normal text-tx3">· pick any</span> : null}
      </legend>
      {q.help ? <Markdown text={q.help} className="mt-0.5 text-[12px] text-tx2" /> : null}
      {freeOnly ? (
        <textarea
          aria-label={q.question}
          className={`${AREA} mt-1`}
          rows={2}
          maxLength={4000}
          placeholder="Your answer…"
          value={state.other}
          disabled={disabled}
          onChange={(e) => setOther(true, e.target.value)}
        />
      ) : (
        <div
          className="mt-1 flex min-w-0 flex-col gap-0.5"
          role={q.multi ? 'group' : 'radiogroup'}
          aria-label={q.question}
        >
          {q.options.map((o) => {
            const { value, description } = optionOf(o);
            const on = state.selected.includes(value);
            return (
              <label
                key={value}
                className="flex min-w-0 cursor-pointer items-start gap-2 rounded px-1 py-1 text-[13px] hover:bg-s2 max-md:min-h-11 max-md:items-center"
              >
                <input
                  type={type}
                  name={`${id}-q`}
                  className="mt-0.5 shrink-0 accent-[var(--ac)] max-md:mt-0"
                  checked={on}
                  disabled={disabled}
                  onChange={(e) => pick(value, e.target.checked)}
                />
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="text-tx">{value}</span>
                  {recommended.includes(value) ? (
                    <span className="ml-1.5 rounded border border-ac px-1 py-px text-[10px] font-semibold text-ac uppercase">
                      Recommended
                    </span>
                  ) : null}
                  {description ? <span className="block text-[12px] text-tx3">{description}</span> : null}
                </span>
              </label>
            );
          })}
          {q.other ? (
            <div className="flex min-w-0 items-center gap-2 px-1 py-0.5 text-[13px] max-md:flex-wrap">
              <label className="flex shrink-0 cursor-pointer items-center gap-2 max-md:min-h-11">
                <input
                  type={type}
                  name={`${id}-q`}
                  className="shrink-0 accent-[var(--ac)]"
                  checked={state.otherOn}
                  disabled={disabled}
                  onChange={(e) => setOther(e.target.checked)}
                />
                <span className="text-tx">Other:</span>
              </label>
              <input
                aria-label={`Other answer: ${q.question}`}
                className={`${INPUT} flex-1`}
                maxLength={4000}
                placeholder="Your own answer…"
                value={state.other}
                disabled={disabled}
                onFocus={() => !state.otherOn && setOther(true)}
                onChange={(e) => setOther(true, e.target.value)}
              />
            </div>
          ) : null}
        </div>
      )}
    </fieldset>
  );
}
