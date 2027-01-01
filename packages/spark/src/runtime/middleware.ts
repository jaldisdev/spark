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

import { entries } from 'virtual:spark/middleware';

import { normalizeMatcher, type NormalizedMatcher } from '../config.js';

/** A normalised matcher as the server reads it; configured ones arrive as plain data. */
type MatcherShape = NormalizedMatcher | { source: string; has: unknown[]; missing: unknown[] };
import type { Next } from '../middleware.js';
import { commands } from './commands.js';
import type { Plan, PlanNode, ServerContext } from './plan.js';
import type { RequestStore } from './request.js';

type Handler = (
  request: Request,
  next: Next,
  context?: { params: Promise<Record<string, unknown>> },
) => Response | Promise<Response>;

function handlerOf(module: Record<string, unknown>, name: string): Handler {
  const exported = module['default'];
  if (typeof exported !== 'function') {
    throw new Error(`${name} must export its middleware function as the default export`);
  }
  // Checked to be a function; its signature is the module's promise to keep.
  return exported as Handler;
}

const globalStack = entries.map((entry) => {
  const config = entry.module['config'] as { matcher?: unknown; prerendered?: unknown } | undefined;
  const exported = config?.matcher;
  const prerendered = entry.prerendered ?? config?.prerendered ?? true;
  if (typeof prerendered !== 'boolean') {
    throw new Error(`${entry.name}: config.prerendered must be true or false`);
  }
  return {
    name: entry.name,
    handler: handlerOf(entry.module, entry.name),
    matcher:
      entry.matcher ??
      (exported === undefined ? null : normalizeMatcher(exported, `${entry.name}: config.matcher`)),
    prerendered,
  };
});

/**
 * For the server: how each global middleware is matched, by position. It
 * decides which of them a request goes through before calling the handler.
 */
export const middlewareMatchers: {
  matcher: readonly MatcherShape[] | null;
  prerendered: boolean;
}[] = globalStack.map(({ matcher, prerendered }) => ({ matcher, prerendered }));

/** JavaScript middleware files in the plan's directories, parents before children. */
export function scopedMiddleware(plan: Plan | null): string[] {
  if (plan === null) return [];
  const found: string[] = [];
  let level: PlanNode[] = [plan.root];
  while (level.length > 0) {
    const below: PlanNode[] = [];
    for (const node of level) {
      const file = node.files.middleware;
      // A `middleware.rs` is the server's: it already ran, in Rust.
      if (file !== undefined && !file.endsWith('.rs') && !found.includes(file)) found.push(file);
      for (const slot of [node.children, ...Object.values(node.slots)]) {
        if (slot?.kind === 'matched') below.push(slot.node);
      }
    }
    level = below;
  }
  return found;
}

/**
 * The route a path leads to, asked of the server's route tree: of the tree
 * the request is answered from (`tree`, from its context), so a rewrite stays
 * where Rust middleware put the request.
 */
export function resolveRoute(path: string, tree?: string | null): Plan | null {
  // The server answers with a plan in the shape `Plan` describes, or null.
  return commands('middleware').invokeSync('spark', 'resolve', [path, tree ?? null]) as Plan | null;
}

/**
 * Run the request through the global middleware the server selected, then
 * through the middleware of the route's directories, and finally `respond`.
 */
export async function runMiddleware(
  request: Request,
  context: ServerContext,
  store: RequestStore,
  load: (file: string) => Promise<Record<string, unknown> | undefined>,
  respond: (request: Request, context: ServerContext) => Promise<Response>,
): Promise<Response> {
  const selected = (context.middleware ?? []).map((index) => {
    const entry = globalStack[index];
    if (entry === undefined)
      throw new Error(`the server selected unknown middleware ${String(index)}`);
    return entry;
  });

  const scoped = async (routed: ServerContext, current: Request): Promise<Response> => {
    const files = scopedMiddleware(routed.route ?? null);
    const handlers = await Promise.all(
      files.map(async (file) => {
        const module = await load(file);
        if (module === undefined)
          throw new Error(`the middleware ${file} is missing from the bundle`);
        return { file, handler: handlerOf(module, file) };
      }),
    );
    const params = Promise.resolve(Object.fromEntries(routed.route?.params ?? []));
    const step = async (index: number, incoming: Request): Promise<Response> => {
      store.request = incoming;
      const layer = handlers[index];
      if (layer === undefined) {
        store.phase = 'render';
        return respond(incoming, routed);
      }
      store.phase = 'middleware';
      const next: Next = async (passed = incoming) => {
        if (passed.url !== incoming.url) {
          throw new Error(
            `${layer.file}: middleware in a route directory cannot change the URL; the route is already chosen. Rewrite in global middleware instead.`,
          );
        }
        const response = await step(index + 1, passed);
        store.phase = 'middleware';
        return response;
      };
      return layer.handler(incoming, next, { params });
    };
    return step(0, current);
  };

  const global = async (index: number, incoming: Request): Promise<Response> => {
    store.request = incoming;
    const layer = selected[index];
    if (layer !== undefined) {
      store.phase = 'middleware';
      const next: Next = async (passed = incoming) => {
        const response = await global(index + 1, passed);
        store.phase = 'middleware';
        return response;
      };
      return layer.handler(incoming, next);
    }
    if (incoming.url === request.url) return scoped(context, incoming);

    const target = new URL(incoming.url);
    if (target.origin !== new URL(request.url).origin) {
      throw new Error(`middleware can only rewrite to a path on this server, not ${target.origin}`);
    }
    const rewrite = `${target.pathname}${target.search}`;
    const routed: ServerContext = {
      ...context,
      route: resolveRoute(target.pathname, context.tree),
      rewrite,
    };
    // The page still renders under the URL the browser shows.
    return scoped(routed, new Request(request.url, incoming));
  };

  return global(0, request);
}
