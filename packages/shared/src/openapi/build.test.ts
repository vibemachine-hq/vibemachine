import { describe, expect, it } from 'vitest';
import { pathParamNames, routeList, routes, toOpenApiPath } from '../api/index.js';
import { buildOpenApi } from './build.js';

const doc = buildOpenApi();

function collectRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectRefs(n, out));
  else if (node !== null && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k === '$ref' && typeof v === 'string') out.push(v);
      else collectRefs(v, out);
    }
  }
  return out;
}

describe('route registry', () => {
  it('operation ids match their keys and are unique', () => {
    for (const [key, route] of Object.entries(routes)) expect(route.operationId).toBe(key);
    expect(new Set(routeList.map((r) => r.operationId)).size).toBe(routeList.length);
  });

  it('method + path pairs are unique', () => {
    const keys = routeList.map((r) => `${r.method} ${r.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('path params match the params schema', () => {
    for (const route of routeList) {
      const names = pathParamNames(route.path).sort();
      expect(Object.keys(route.params?.shape ?? {}).sort(), route.operationId).toEqual(names);
    }
  });

  it('every route declares scopes and GET routes have no body', () => {
    for (const route of routeList) {
      expect(route.scopes.length, route.operationId).toBeGreaterThan(0);
      if (route.method === 'GET') expect(route.body, route.operationId).toBeUndefined();
    }
  });

  it('covers the required resource groups', () => {
    const tags = new Set(routeList.flatMap((r) => r.tags));
    for (const tag of ['system', 'projects', 'repos', 'tasks', 'milestones', 'inbox', 'memory']) {
      expect(tags.has(tag), tag).toBe(true);
    }
    for (const action of ['start', 'review', 'verify', 'done', 'reject', 'block', 'reopen', 'cancel']) {
      expect(
        routeList.some((r) => r.method === 'POST' && r.path === `/tasks/:id/${action}`),
        action,
      ).toBe(true);
    }
    expect(routes.getNextTask.path).toBe('/projects/:id/tasks/next');
    expect(routes.bulkTasks.path).toBe('/tasks/bulk');
  });
});

describe('buildOpenApi', () => {
  it('is an OpenAPI 3.1 document', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.jsonSchemaDialect).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);
  });

  it('contains every registry route', () => {
    for (const route of routeList) {
      const op = doc.paths[toOpenApiPath(route.path)]?.[route.method.toLowerCase()];
      expect(op?.operationId, `${route.method} ${route.path}`).toBe(route.operationId);
      expect(op?.['x-scopes']).toEqual([...route.scopes]);
      expect(Object.keys(op?.responses ?? {})).toEqual([String(route.status ?? 200), 'default']);
    }
    const count = Object.values(doc.paths).reduce((n, item) => n + Object.keys(item).length, 0);
    expect(count).toBe(routeList.length);
  });

  it('only references existing components', () => {
    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.startsWith('#/components/schemas/'), ref).toBe(true);
      expect(doc.components.schemas[ref.slice('#/components/schemas/'.length)], ref).toBeDefined();
    }
    expect(JSON.stringify(doc)).not.toContain('$defs');
  });

  it('has components for every SPEC §4 entity', () => {
    for (const name of [
      'Project',
      'Repo',
      'Task',
      'Milestone',
      'InboxItem',
      'Run',
      'Node',
      'Device',
      'Account',
      'Memory',
      'Prompt',
      'ActivityEvent',
      'ApiToken',
      'Secret',
      'Schedule',
      'McpServer',
      'PushSubscription',
      'GlobalConfig',
      'ApiErrorBody',
    ]) {
      expect(doc.components.schemas[name], name).toBeDefined();
    }
  });

  it('describes parameters, bodies and errors', () => {
    const list = doc.paths['/projects/{id}/tasks']?.get;
    expect(list?.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual([
      'path:id',
      'query:status',
      'query:source',
      'query:mode',
      'query:milestone',
      'query:label',
      'query:q',
      'query:lane',
      'query:limit',
      'query:cursor',
      'query:fields',
      'query:filter',
    ]);
    expect(list?.parameters?.[1]?.schema).toEqual({ $ref: '#/components/schemas/TaskStatus' });
    // List conventions (SPEC §17.21): `filter[field][op]=` is a deepObject parameter.
    const filter = list?.parameters?.find((p) => p.name === 'filter');
    expect(filter).toMatchObject({ in: 'query', style: 'deepObject', explode: true });
    expect(JSON.stringify(filter?.schema)).toContain('"done_at"');
    expect(doc.paths['/projects']?.get?.responses['200']?.content?.['application/json'].schema).toMatchObject({
      required: ['items', 'next_cursor'],
    });

    const create = doc.paths['/projects']?.post;
    expect(create?.requestBody).toEqual({
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/ProjectCreateInput' } } },
    });
    expect(create?.responses['201']?.content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/Project',
    });
    expect(create?.responses.default?.content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ApiErrorBody',
    });
    // All-optional action bodies may be omitted.
    expect(doc.paths['/tasks/{id}/start']?.post?.requestBody?.required).toBe(false);
    // Public endpoints need no token.
    expect(doc.paths['/health']?.get?.security).toEqual([]);
  });

  it('gives schemas with defaults a separate input component', () => {
    const input = doc.components.schemas.RepoCreateInput as { required?: string[] };
    const output = doc.components.schemas.RepoCreate as { required?: string[] };
    expect(input.required).toEqual(['name']);
    expect(output.required).toContain('role');
  });

  it('is serialisable and stable', () => {
    expect(JSON.stringify(buildOpenApi())).toBe(JSON.stringify(doc));
  });
});
