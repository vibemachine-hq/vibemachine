// Backward compatibility of a `--json` output schema (task VM-862, docs/COMPATIBILITY.md): what a script reading the
// old output relies on must still hold. Breaking: a field removed, a required field made optional, a value that may
// now have another type (string → string|null, number → string), an array that is no longer one. Additive (allowed):
// new fields, new enum values (consumers ignore unknown fields and tolerate unknown enum values), narrower types.

type Schema = Record<string, unknown>;

interface Ctx {
  oldDefs: Record<string, Schema>;
  newDefs: Record<string, Schema>;
}

function resolve(s: Schema | undefined, defs: Record<string, Schema>, depth = 0): Schema {
  if (!s) return {};
  const ref = s.$ref;
  if (typeof ref === 'string' && depth < 50) {
    const name = ref.replace(/^#\/(\$defs|definitions)\//, '');
    return resolve(defs[name], defs, depth + 1);
  }
  return s;
}

/** The alternatives of a schema (`anyOf`/`oneOf`, or itself), resolved. */
function variants(s: Schema, defs: Record<string, Schema>): Schema[] {
  const r = resolve(s, defs);
  const alts = (r.anyOf ?? r.oneOf) as Schema[] | undefined;
  return alts ? alts.flatMap((a) => variants(a, defs)) : [r];
}

/** The JSON kinds a schema admits (`integer` counts as `number`); `any` = unconstrained. */
function kinds(s: Schema, defs: Record<string, Schema>): Set<string> {
  const out = new Set<string>();
  for (const v of variants(s, defs)) {
    const t = v.type;
    if (Array.isArray(t)) for (const x of t) out.add(x === 'integer' ? 'number' : String(x));
    else if (typeof t === 'string') out.add(t === 'integer' ? 'number' : t);
    else if ('const' in v) out.add(v.const === null ? 'null' : typeof v.const);
    else if (Array.isArray(v.enum)) for (const e of v.enum) out.add(e === null ? 'null' : typeof e);
    else if (v.properties) out.add('object');
    else out.add('any');
  }
  return out;
}

const first = (s: Schema, defs: Record<string, Schema>, kind: string): Schema | undefined =>
  variants(s, defs).find((v) => v.type === kind || (kind === 'object' && v.properties !== undefined));

function compare(oldS: Schema, newS: Schema, path: string, ctx: Ctx, out: string[], depth: number): void {
  if (depth > 30) return;
  const ok = kinds(oldS, ctx.oldDefs);
  const nk = kinds(newS, ctx.newDefs);
  if (nk.has('any') && !ok.has('any')) {
    out.push(`${path}: now unconstrained (was ${[...ok].join('|')})`);
    return;
  }
  if (!ok.has('any')) {
    const added = [...nk].filter((k) => !ok.has(k));
    if (added.length > 0) out.push(`${path}: may now be ${added.join('|')} (was ${[...ok].join('|')})`);
  }
  const oldObj = first(oldS, ctx.oldDefs, 'object');
  const newObj = first(newS, ctx.newDefs, 'object');
  if (oldObj?.properties && newObj) {
    const op = oldObj.properties as Record<string, Schema>;
    const np = (newObj.properties ?? {}) as Record<string, Schema>;
    const oreq = new Set((oldObj.required as string[] | undefined) ?? []);
    const nreq = new Set((newObj.required as string[] | undefined) ?? []);
    for (const [key, sub] of Object.entries(op)) {
      const p = path ? `${path}.${key}` : key;
      if (!(key in np)) {
        out.push(`${p}: removed`);
        continue;
      }
      if (oreq.has(key) && !nreq.has(key)) out.push(`${p}: no longer always present`);
      compare(sub, np[key]!, p, ctx, out, depth + 1);
    }
  }
  const oldArr = first(oldS, ctx.oldDefs, 'array');
  const newArr = first(newS, ctx.newDefs, 'array');
  if (oldArr?.items && newArr?.items) {
    compare(oldArr.items as Schema, newArr.items as Schema, `${path}[]`, ctx, out, depth + 1);
  }
}

/** Breaking changes from `before` to `after` (JSON Schemas of an output); empty = compatible. */
export function breakingChanges(before: Schema, after: Schema): string[] {
  const out: string[] = [];
  const ctx = {
    oldDefs: ((before.$defs ?? before.definitions) as Record<string, Schema> | undefined) ?? {},
    newDefs: ((after.$defs ?? after.definitions) as Record<string, Schema> | undefined) ?? {},
  };
  compare(before, after, '', ctx, out, 0);
  return out;
}
