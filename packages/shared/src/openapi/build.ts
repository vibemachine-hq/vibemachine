import { z } from 'zod';
import { API_PREFIX, PRODUCT_NAME, VERSION } from '../constants.js';
import { routeList } from '../api/routes.js';
import { toOpenApiPath, type RouteDef } from '../api/route.js';
import type { Deprecation } from '../deprecation.js';
import { ApiErrorBody } from '../schemas/error.js';
import { schemaRegistry } from '../schemas/registry.js';
// Load every schema module so all entities are registered as components.
import '../schemas/index.js';

/** A JSON Schema 2020-12 object (as emitted by zod). */
export type JsonSchema = Record<string, unknown>;

export interface OpenApiParameter {
  name: string;
  in: 'path' | 'query';
  required: boolean;
  description?: string;
  schema: JsonSchema;
  /** `deepObject` for nested query objects (`filter[status][ne]=done`). */
  style?: 'deepObject';
  explode?: boolean;
}

export interface OpenApiOperation {
  operationId: string;
  summary: string;
  tags: string[];
  /** Allowed token scopes (vendor extension). */
  'x-scopes': string[];
  /** Deprecated route (task VM-862) and its removal (vendor extension). */
  deprecated?: true;
  'x-deprecation'?: Deprecation;
  security?: Array<Record<string, string[]>>;
  parameters?: OpenApiParameter[];
  requestBody?: { required: boolean; content: { 'application/json': { schema: JsonSchema } } };
  responses: Record<string, { description: string; content?: { 'application/json': { schema: JsonSchema } } }>;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  jsonSchemaDialect: string;
  info: { title: string; version: string; description?: string };
  servers: Array<{ url: string }>;
  security: Array<Record<string, string[]>>;
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: {
    schemas: Record<string, JsonSchema>;
    securitySchemes: Record<string, unknown>;
  };
}

export interface BuildOpenApiOptions {
  /** Routes to document (default: the full registry). */
  routes?: readonly RouteDef[];
  /** Server URL (default: `API_PREFIX`, relative to the master origin). */
  serverUrl?: string;
}

type Io = 'input' | 'output';
const COMPONENTS = '#/components/schemas/';
const DIALECT = 'https://json-schema.org/draft/2020-12/schema';

/**
 * zod emits `additionalProperties: false` for objects in output mode only. Objects strip unknown keys rather than
 * rejecting them, so the flag is dropped everywhere: input and output shapes then only differ where it matters
 * (defaults, transforms).
 */
const override = (ctx: { jsonSchema: Record<string, unknown> }) => {
  if (ctx.jsonSchema.additionalProperties === false) delete ctx.jsonSchema.additionalProperties;
};

function stripMeta(schema: JsonSchema): JsonSchema {
  const { $schema: _s, $id: _i, id: _id, ...rest } = schema;
  return rest;
}

/** Recursively rewrites `#/$defs/<id>` refs using `mapRef`. */
function rewriteRefs(node: unknown, mapRef: (ref: string) => string): unknown {
  if (Array.isArray(node)) return node.map((n) => rewriteRefs(n, mapRef));
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    out[k] = k === '$ref' && typeof v === 'string' ? mapRef(v) : rewriteRefs(v, mapRef);
  }
  return out;
}

/**
 * Converts registered schemas into OpenAPI components. A schema whose input shape (request) differs from its output
 * shape (response) — e.g. because of defaults or transforms — gets an extra `<id>Input` component.
 */
class ComponentBuilder {
  readonly schemas: Record<string, JsonSchema> = {};
  private readonly inputIds = new Set<string>();

  constructor() {
    const gen = (io: Io, uri: (id: string) => string) =>
      z.toJSONSchema(schemaRegistry, { target: 'draft-2020-12', io, uri, override }).schemas as Record<
        string,
        JsonSchema
      >;
    const output = gen('output', (id) => COMPONENTS + id);
    const plainInput = gen('input', (id) => COMPONENTS + id);
    // Fixed point: a schema also needs an input variant when it references one that does.
    let changed = true;
    for (const id of Object.keys(output)) {
      if (JSON.stringify(output[id]) !== JSON.stringify(plainInput[id])) this.inputIds.add(id);
    }
    let input = plainInput;
    while (changed) {
      changed = false;
      input = gen('input', (id) => COMPONENTS + this.componentName(id, 'input'));
      for (const id of Object.keys(output)) {
        if (!this.inputIds.has(id) && JSON.stringify(output[id]) !== JSON.stringify(input[id])) {
          this.inputIds.add(id);
          changed = true;
        }
      }
    }
    for (const [id, schema] of Object.entries(output)) this.schemas[id] = stripMeta(schema);
    for (const id of this.inputIds) this.schemas[`${id}Input`] = stripMeta(input[id] as JsonSchema);
  }

  componentName(id: string, io: Io): string {
    return io === 'input' && this.inputIds.has(id) ? `${id}Input` : id;
  }

  /** JSON Schema for `schema`, with registered sub-schemas referenced from `#/components/schemas`. */
  toSchema(schema: z.ZodType, io: Io): JsonSchema {
    const id = schemaRegistry.get(schema)?.id;
    if (id !== undefined) return { $ref: COMPONENTS + this.componentName(id, io) };
    const raw = z.toJSONSchema(schema, { target: 'draft-2020-12', io, metadata: schemaRegistry, override });
    const { $defs, ...body } = stripMeta(raw);
    for (const defId of Object.keys(($defs as Record<string, unknown> | undefined) ?? {})) {
      if (this.schemas[defId] === undefined) throw new Error(`OpenAPI: unregistered shared schema "${defId}"`);
    }
    return rewriteRefs(body, (ref) =>
      ref.startsWith('#/$defs/') ? COMPONENTS + this.componentName(ref.slice('#/$defs/'.length), io) : ref,
    ) as JsonSchema;
  }
}

function parameters(c: ComponentBuilder, schema: z.ZodObject, where: 'path' | 'query'): OpenApiParameter[] {
  const json = c.toSchema(schema, 'input');
  const props = (json.properties ?? {}) as Record<string, JsonSchema>;
  const required = new Set((json.required ?? []) as string[]);
  return Object.entries(props).map(([name, s]) => {
    const { description, ...rest } = s;
    const p: OpenApiParameter = { name, in: where, required: where === 'path' || required.has(name), schema: rest };
    if (typeof description === 'string') p.description = description;
    const types = [rest.type, ...((rest.anyOf as JsonSchema[] | undefined) ?? []).map((x) => x.type)].flat();
    if (where === 'query' && types.includes('object')) Object.assign(p, { style: 'deepObject', explode: true });
    return p;
  });
}

const jsonContent = (schema: JsonSchema) => ({ 'application/json': { schema } });

/** Builds the OpenAPI 3.1 document of the REST API from the route registry. */
export function buildOpenApi(options: BuildOpenApiOptions = {}): OpenApiDocument {
  const c = new ComponentBuilder();
  const errorRef = c.toSchema(ApiErrorBody, 'output');
  const paths: OpenApiDocument['paths'] = {};

  for (const route of options.routes ?? routeList) {
    const op: OpenApiOperation = {
      operationId: route.operationId,
      summary: route.summary,
      tags: [...route.tags],
      'x-scopes': [...route.scopes],
      ...(route.deprecated ? { deprecated: true as const, 'x-deprecation': route.deprecated } : {}),
      responses: {
        [String(route.status ?? 200)]: {
          description: 'Success',
          content: jsonContent(c.toSchema(route.response, 'output')),
        },
        default: { description: 'Error', content: jsonContent(errorRef) },
      },
    };
    if (route.scopes.includes('public')) op.security = [];
    const params = [
      ...(route.params ? parameters(c, route.params, 'path') : []),
      ...(route.query ? parameters(c, route.query, 'query') : []),
    ];
    if (params.length > 0) op.parameters = params;
    if (route.body) {
      // A body that accepts `{}` (all fields optional) may be omitted; the master treats a missing body as `{}`.
      const optional = route.body.safeParse(undefined).success || route.body.safeParse({}).success;
      op.requestBody = { required: !optional, content: jsonContent(c.toSchema(route.body, 'input')) };
    }
    const path = toOpenApiPath(route.path);
    const item = (paths[path] ??= {});
    const method = route.method.toLowerCase();
    if (item[method]) throw new Error(`OpenAPI: duplicate route ${route.method} ${route.path}`);
    item[method] = op;
  }

  return {
    openapi: '3.1.0',
    jsonSchemaDialect: DIALECT,
    info: {
      title: `${PRODUCT_NAME} API`,
      version: VERSION,
      description: 'Generated from the zod schemas and route registry in @vibem/shared.',
    },
    servers: [{ url: options.serverUrl ?? API_PREFIX }],
    security: [{ bearer: [] }],
    paths,
    components: {
      schemas: c.schemas,
      securitySchemes: {
        bearer: {
          type: 'http',
          scheme: 'bearer',
          description: 'API token (owner, controller, run or node scope); the web UI uses the owner session cookie',
        },
      },
    },
  };
}
