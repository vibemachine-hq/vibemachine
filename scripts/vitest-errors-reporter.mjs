// Vitest reporter (VM-2982): writes the run's unhandled errors as JSON to VIBEM_TEST_ERRORS_FILE. Vitest's JSON report
// leaves them out, so scripts/test-rerun.mjs could not see them.
import { writeFileSync } from 'node:fs';

export default class UnhandledErrorsReporter {
  onTestRunEnd(_modules, unhandledErrors) {
    const file = process.env.VIBEM_TEST_ERRORS_FILE;
    if (!file) return;
    const errors = unhandledErrors.map((e) => ({
      // The file that ran when the error came up: for a leaked timer often not the one that started it.
      file: e.VITEST_TEST_PATH ?? null,
      name: e.name ?? 'Error',
      message: String(e.message ?? ''),
    }));
    writeFileSync(file, JSON.stringify(errors));
  }
}
