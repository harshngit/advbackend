import type { Express } from 'express';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { buildOpenApiDocument } from '../src/docs/openapi.js';

/** Swagger UI and the spec itself are not API routes. */
const IGNORED_PREFIXES = ['/docs'];

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  name: string;
  regexp: RegExp & { fast_slash?: boolean };
  handle: { stack?: Layer[] };
}

/** Express 4 stores a mount path only as a RegExp; turn `^\/v1\/?(?=\/|$)` back into `/v1`. */
function mountPath(layer: Layer): string {
  if (layer.regexp.fast_slash) return '';
  return layer.regexp.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\(.)/g, '$1');
}

function collect(stack: Layer[], prefix: string, out: Set<string>): void {
  for (const layer of stack) {
    if (layer.route) {
      const path = (prefix + layer.route.path).replace(/\/$/, '') || '/';
      for (const method of Object.keys(layer.route.methods)) {
        out.add(`${method.toUpperCase()} ${path.replace(/:(\w+)/g, '{$1}')}`);
      }
    } else if (layer.name === 'router' && layer.handle.stack) {
      collect(layer.handle.stack, prefix + mountPath(layer), out);
    }
  }
}

function registeredRoutes(app: Express): string[] {
  const out = new Set<string>();
  const router = (app as unknown as { _router: { stack: Layer[] } })._router;
  collect(router.stack, '', out);
  return [...out]
    .filter((r) => !IGNORED_PREFIXES.some((p) => r.split(' ')[1]!.startsWith(p)))
    .sort();
}

function documentedRoutes(): string[] {
  const doc = buildOpenApiDocument();
  return Object.entries(doc.paths ?? {})
    .flatMap(([path, item]) =>
      Object.keys(item as object)
        .filter((m) => ['get', 'post', 'put', 'patch', 'delete'].includes(m))
        .map((m) => `${m.toUpperCase()} ${path}`),
    )
    .sort();
}

describe('OpenAPI route coverage', () => {
  const routes = registeredRoutes(createApp());
  const documented = documentedRoutes();

  it('finds the routes (sanity check on the router walk)', () => {
    expect(routes).toContain('GET /v1/me');
    expect(routes).toContain('POST /v1/auth/login');
    expect(routes).toContain('GET /health');
    expect(routes).toContain('POST /v1/leads/{id}/convert');
    expect(routes).toContain('PUT /v1/notes/{id}/voice');
  });

  it('documents every registered route', () => {
    expect(routes.filter((r) => !documented.includes(r))).toEqual([]);
  });

  it('documents the "Recently deleted" query params (leads and notes)', () => {
    const doc = buildOpenApiDocument();
    const params = (path: string) =>
      ((doc.paths?.[path]?.get?.parameters ?? []) as Array<{ name?: string; in?: string }>)
        .filter((p) => p.in === 'query')
        .map((p) => p.name);
    expect(params('/v1/leads')).toContain('deleted');
    expect(params('/v1/notes')).toContain('deleted');
  });

  it('has no documented route that does not exist', () => {
    expect(documented.filter((r) => !routes.includes(r))).toEqual([]);
  });
});
