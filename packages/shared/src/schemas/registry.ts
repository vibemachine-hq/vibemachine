import { z } from 'zod';

export interface SchemaMeta {
  /** Component name in the OpenAPI document (`#/components/schemas/<id>`); absent = inlined. */
  id?: string;
  description?: string;
}

/**
 * Registry of schema metadata used for OpenAPI generation. Schemas registered with an `id` become reusable
 * components; others are inlined (optionally with a description).
 */
export const schemaRegistry = z.registry<SchemaMeta>();

const ids = new Set<string>();

/** Registers `schema` as component `id` and returns it unchanged (keeps the precise zod type). */
export function named<T extends z.ZodType>(id: string, schema: T, description?: string): T {
  if (ids.has(id)) throw new Error(`schema id "${id}" registered twice`);
  if (schemaRegistry.has(schema)) throw new Error(`schema "${id}" is already registered`);
  ids.add(id);
  schemaRegistry.add(schema, description === undefined ? { id } : { id, description });
  return schema;
}

/** Returns a copy of `schema` carrying a description in the OpenAPI document (not a component). */
export function described<T extends z.ZodType>(schema: T, description: string): T {
  const copy = schema.clone() as T;
  schemaRegistry.add(copy, { description });
  return copy;
}
