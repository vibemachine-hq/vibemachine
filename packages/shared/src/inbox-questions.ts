/**
 * One question per inbox card (task VM-927): a `question`/`decision` item holds exactly one question with its own
 * options, default and recommendation. Runs used to pack several ("Q1 … Q5") behind one set of options, so the owner
 * could not answer them one by one and the default answered all of them at once. This heuristic finds such items; the
 * master refuses them with a message to file one item per question (sharing a `group`).
 */

/** The item types that must hold a single question. */
export const SINGLE_QUESTION_TYPES = ['question', 'decision'] as const;

export interface QuestionText {
  title: string;
  context?: string | undefined;
  options?: readonly { key: string; label: string; description?: string | undefined }[] | undefined;
}

/** `Q1:` / `Q2)` / `**Q3.**` / `(Q4 -` — a question marker with its number. */
const Q_MARKER = /(?:^|[\s([*#_>|])Q\s?(\d{1,2})\s*(?:\*\*)?\s*[:.)\-–—]/gim;
/** `Question 1` / `question 2:` */
const QUESTION_N = /\bquestion\s+#?(\d{1,2})\b/gi;
/** A numbered line that asks something: `1. Should …?`, `2) Which …?`, `(3) …?`, `- **4.** …?` */
const NUMBERED_LINE = /^\s*(?:[-*]\s+)?(?:\*\*)?\(?(\d{1,2})[.)](?:\*\*)?\s+.*\?\s*(?:\*\*)?\s*$/gm;
/** Numbered questions inside one line (a title): `1) Gemini auth? 2) Ollama host?` */
const NUMBERED_INLINE = /(?:^|\s)\(?(\d{1,2})[.)]\s[^?]{1,300}\?/g;
/** Option keys of several questions: `q1a`, `q2-yes`, `Q3_b`. */
const Q_OPTION_KEY = /^q(\d{1,2})(?:[._:-]?[a-z0-9]+)$/i;

function numbers(re: RegExp, text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(re)) out.add(String(Number(m[1])));
  return out;
}

/**
 * The questions an item seems to hold when it holds more than one (`['Q1', 'Q2']`, `['1.', '2.']`), else `[]`.
 * Single questions pass: one `Q1`, one numbered question, numbered steps or facts without question marks.
 */
export function multipleQuestions(item: QuestionText): string[] {
  const options = item.options ?? [];
  const text = [item.title, item.context ?? '', ...options.map((o) => `${o.label} ${o.description ?? ''}`)].join('\n');
  const q = new Set([...numbers(Q_MARKER, text), ...numbers(QUESTION_N, text)]);
  for (const o of options) {
    const m = Q_OPTION_KEY.exec(o.key);
    if (m) q.add(String(Number(m[1])));
  }
  if (q.size >= 2) return [...q].sort((a, b) => Number(a) - Number(b)).map((n) => `Q${n}`);
  const numbered = numbers(NUMBERED_LINE, item.context ?? '');
  for (const n of numbers(NUMBERED_INLINE, item.title)) numbered.add(n);
  if (numbered.size >= 2) return [...numbered].sort((a, b) => Number(a) - Number(b)).map((n) => `${n}.`);
  return [];
}

/** The error text for an item with several questions (`found` from `multipleQuestions`). */
export function multipleQuestionsMessage(found: readonly string[]): string {
  return (
    `this item asks ${found.length} questions (${found.join(', ')}): file one question/decision item per question, ` +
    'each with options that answer that question, a default and a recommendation (vibem ask … --opt … --default … ' +
    '--recommend …), and give them one --group (e.g. the task key plus a short topic, VM-823-ai-setup) so the inbox ' +
    'shows them together; put shared background in a proposal doc and link it in each context'
  );
}
