/**
 * The values of a condition line (`path = a, b`) as text and back, for automation rules and pipeline triggers. The
 * master compares with `===`, so every value reads back as it was (VM-2616): a text that would read as something else
 * (`42`, `true`, `done, but slow`, an empty one) is written quoted, as a JSON string.
 */
export type ConditionValue = string | number | boolean | null;

function quoted(text: string): string | null {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === 'string') return v;
  } catch {
    // Not JSON (`"C:\dir"`): the text between the quotes.
  }
  return text.slice(1, -1);
}

/** A number that would not read back as typed (`2.10`, `0042`: versions, hashes) stays text (VM-2617). */
function scalar(text: string): ConditionValue {
  if (text === 'null') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (/^-?\d/.test(text) && String(Number(text)) === text) return Number(text);
  return quoted(text) ?? text;
}

/** The comma-separated values of a line; commas inside "…" belong to the value. Null when one is missing. */
export function parseConditionValues(text: string): ConditionValue[] | null {
  const parts = text.match(/(?:^|,)(?:\s*"(?:[^"\\]|\\.)*"\s*(?=,|$)|[^,]*)/g) ?? [''];
  const values = parts.map((p, i) => (i === 0 && !text.startsWith(',') ? p : p.replace(/^,/, '')).trim());
  return values.includes('') ? null : values.map(scalar);
}

function valueText(v: unknown): string {
  if (typeof v !== 'string') return String(v);
  const back = /[\r\n]/.test(v) ? null : parseConditionValues(v);
  return back?.length === 1 && back[0] === v ? v : JSON.stringify(v);
}

/** What {@link parseConditionValues} reads back as the same values. */
export function conditionValuesText(v: unknown): string {
  return Array.isArray(v) ? v.map(valueText).join(', ') : valueText(v);
}
