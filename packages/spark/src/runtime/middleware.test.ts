//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026-present Jaldis B.V.
//
// Licensed under the MIT OR Apache-2.0 license (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     https://opensource.org/licenses/MIT
//     https://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//

import { afterEach, describe, expect, it, vi } from 'vitest';

import { cookies } from '../headers.js';
import type { Middleware, Next } from '../middleware.js';
import type { Plan, PlanNode, ServerContext } from './plan.js';
import { createRequestStore, requestStorage, withCookies } from './request.js';

const calls: string[] = [];

const tagging =
  (name: string): Middleware =>
  async (request, next) => {
    calls.push(`${name}:in`);
    const response = await next();
    calls.push(`${name}:out`);
    response.headers.append('x-stack', name);
    return response;
  };

const rewriting: Middleware = (request, next) => {
  const url = new URL(request.url);
  if (url.pathname !== '/old') return next();
  return next(new Request(new URL('/new?from=old', url), request));
};

const setsCookie: Middleware = async (_request, next) => {
  (await cookies()).set('visited', 'yes');
  const response = await next();
  (await cookies()).set('after', 'too');
  return response;
};

vi.mock('virtual:spark/middleware', () => ({
  entries: [
    {
      name: 'outer',
      module: { default: tagging('outer') },
      matcher: undefined,
      prerendered: undefined,
    },
    {
      name: 'inner',
      module: { default: tagging('inner'), config: { prerendered: false } },
      matcher: undefined,
      prerendered: undefined,
    },
    { name: 'rewriting', module: { default: rewriting }, matcher: undefined, prerendered: false },
    {
      name: 'cookies',
      module: { default: setsCookie, config: { matcher: '/account' } },
      matcher: undefined,
      prerendered: undefined,
    },
  ],
}));

const { middlewareMatchers, runMiddleware, scopedMiddleware } = await import('./middleware.js');

function node(directory: string, files: PlanNode['files'], child?: PlanNode): PlanNode {
  return {
    directory,
    files,
    segment: directory,
    params: [],
    leaf: child === undefined ? 'page' : null,
    children: child === undefined ? null : { kind: 'matched', node: child },
    slots: {},
  };
}

const plan: Plan = {
  host: null,
  leaf: 'page',
  intercepted: false,
  params: [['project', 'apollo']],
  root: node(
    '',
    { layout: 'layout.tsx' },
    node(
      '(workspace)',
      { middleware: '(workspace)/middleware.ts' },
      node('projects', { page: 'p.tsx' }),
    ),
  ),
};

const scopedModules: Record<string, Record<string, unknown>> = {
  '(workspace)/middleware.ts': {
    default: async (
      request: Request,
      next: Next,
      context: { params: Promise<Record<string, unknown>> },
    ) => {
      const response = await next();
      response.headers.set('x-params', JSON.stringify(await context.params));
      return response;
    },
  },
};

async function run(
  url: string,
  context: ServerContext,
  respond?: (request: Request, context: ServerContext) => Promise<Response>,
): Promise<{ response: Response; seen: { url: string; context: ServerContext } | undefined }> {
  const request = new Request(url);
  const store = createRequestStore(request);
  let seen: { url: string; context: ServerContext } | undefined;
  const response = await requestStorage.run(store, async () =>
    withCookies(
      await runMiddleware(
        request,
        context,
        store,
        (file) => Promise.resolve(scopedModules[file]),
        respond ??
          ((answered, answeredContext) => {
            seen = { url: answered.url, context: answeredContext };
            calls.push('respond');
            return Promise.resolve(new Response('page'));
          }),
      ),
      store,
    ),
  );
  return { response, seen };
}

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

describe('middleware', () => {
  it('reports each module’s matcher to the server', () => {
    expect(middlewareMatchers).toEqual([
      { matcher: null, prerendered: true },
      { matcher: null, prerendered: false },
      { matcher: null, prerendered: false },
      { matcher: [{ source: '/account', has: [], missing: [] }], prerendered: true },
    ]);
  });

  it('runs the selected global middleware outermost first', async () => {
    const { response } = await run('http://localhost/', { middleware: [0, 1] });
    expect(calls).toEqual(['outer:in', 'inner:in', 'respond', 'inner:out', 'outer:out']);
    expect(response.headers.get('x-stack')).toBe('inner, outer');
  });

  it('skips the middleware the server did not select', async () => {
    await run('http://localhost/', { middleware: [1] });
    expect(calls).toEqual(['inner:in', 'respond', 'inner:out']);
  });

  it('lets global middleware rewrite to another route', async () => {
    const resolved: Plan = {
      host: null,
      leaf: 'page',
      intercepted: false,
      params: [],
      root: node('new', { page: 'new/page.tsx' }),
    };
    const invokeSync = vi.fn(() => resolved);
    vi.stubGlobal(Symbol.for('spark.commands'), { invokeSync });
    // Answered from a tree Rust middleware assigned, the rewrite stays in it
    const { seen } = await run('http://localhost/old', {
      middleware: [2],
      route: null,
      tree: 'standalone',
    });
    expect(invokeSync).toHaveBeenCalledWith('spark', 'resolve', ['/new', 'standalone']);
    expect(seen?.url).toBe('http://localhost/old');
    expect(seen?.context.route).toBe(resolved);
    expect(seen?.context.rewrite).toBe('/new?from=old');
  });

  it('runs the middleware of the route’s directories with its parameters', async () => {
    expect(scopedMiddleware(plan)).toEqual(['(workspace)/middleware.ts']);
    const { response } = await run('http://localhost/projects/apollo', { route: plan });
    expect(response.headers.get('x-params')).toBe('{"project":"apollo"}');
  });

  it('keeps route middleware from changing the URL', async () => {
    scopedModules['(workspace)/middleware.ts'] = {
      default: (request: Request, next: Next) => next(new Request('http://localhost/elsewhere')),
    };
    await expect(run('http://localhost/projects/apollo', { route: plan })).rejects.toThrow(
      'cannot change the URL',
    );
  });

  it('lets middleware set cookies before and after the page', async () => {
    const { response } = await run('http://localhost/account', { middleware: [3] });
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringContaining('visited=yes'),
      expect.stringContaining('after=too'),
    ]);
  });
});
