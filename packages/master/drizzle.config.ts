import { defineConfig } from 'drizzle-kit';

// `pnpm --filter @vibem/master db:generate` writes a new SQL migration into ./drizzle after schema changes.
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
