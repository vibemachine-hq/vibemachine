/**
 * Click-QA results (task VM-530): every screen's test writes `<OUT>/.parts/<project>[-dark]/<nn>-<screen>.json`; this
 * global teardown of `qa.config.ts` joins them in screen order into `<OUT>/<project>[-dark].json` (the file the
 * click-QA reviews read) and removes the parts.
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OUT = process.env.VIBEM_QA_OUT ?? '/var/tmp/VibeMachine-shots/click-qa';
export const PARTS = '.parts';

export function mergeQaParts(out = OUT): string[] {
  const root = join(out, PARTS);
  if (!existsSync(root)) return [];
  const written: string[] = [];
  for (const variant of readdirSync(root).sort()) {
    const dir = join(root, variant);
    const results = readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .flatMap((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as unknown[]);
    const file = join(out, `${variant}.json`);
    writeFileSync(file, JSON.stringify(results, null, 2));
    written.push(file);
  }
  rmSync(root, { recursive: true, force: true });
  return written;
}

/** Global teardown (Playwright passes its config; the output dir comes from VIBEM_QA_OUT). */
export default function teardown(): void {
  for (const file of mergeQaParts()) console.log(`click-qa: ${file}`);
}
