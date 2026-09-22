//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

import { renderToReadableStream } from '@vitejs/plugin-rsc/rsc';
import { Suspense, type ComponentType, type ReactNode } from 'react';
import { files, modules } from 'virtual:spark/routes';

import type * as SsrEntry from './entry.ssr.js';
import type { OutletPayload, Payload, RouterState, SegmentPayload } from './payload.js';
import {
  leafFile,
  rendersOnFullLoad,
  type PlanNode,
  type PlanSlot,
  type ServerContext,
} from './plan.js';
import { Outlet } from './segments.js';

const COMPONENT_TYPE = 'text/x-component';
const ROUTER_STATE_HEADER = 'spark-router-state';
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

/** Read by the server to build and check the route tree. */
export const routeFiles = files;

type Params = Record<string, unknown>;
type RouteHandler = (
  request: Request,
  context: { params: Promise<Params> },
) => Response | Promise<Response>;
type Component = ComponentType<Record<string, unknown>>;

async function load(file: string | undefined): Promise<Record<string, unknown> | undefined> {
  if (file === undefined) return undefined;
  const loader = modules[file];
  if (loader === undefined) throw new Error(`the route file ${file} is missing from the bundle`);
  return loader();
}

async function component(file: string | undefined): Promise<Component | undefined> {
  const module = await load(file);
  if (module === undefined) return undefined;
  const exported = module['default'];
  if (typeof exported !== 'function')
    throw new Error(`${String(file)} must export a component as its default`);
  return exported as Component;
}

function paramsOf(node: PlanNode): Promise<Params> {
  return Promise.resolve(Object.fromEntries(node.params));
}

function segmentKey(node: PlanNode): string {
  return `${node.directory}:${node.segment}`;
}

/** What a request asks for: a full page, or a navigation from a known state. */
type Rendering = {
  searchParams: Promise<Record<string, string>>;
  /** The client's segments, for navigations; undefined on a full load. */
  client: RouterState | undefined;
};

/** A level's own wrappers around its children: its template, then its boundaries, then its loading state. */
async function wrapChildren(node: PlanNode, children: ReactNode): Promise<ReactNode> {
  const Loading = await component(node.files.loading);
  const Template = await component(node.files.template);
  let wrapped = children;
  if (Loading !== undefined) wrapped = <Suspense fallback={<Loading />}>{wrapped}</Suspense>;
  if (Template !== undefined) wrapped = <Template>{wrapped}</Template>;
  return wrapped;
}

async function levelElement(node: PlanNode): Promise<ReactNode> {
  const children = await wrapChildren(node, <Outlet name="children" />);
  const Layout = await component(node.files.layout);
  if (Layout === undefined) return children;
  const slots: Record<string, ReactNode> = {};
  for (const name of Object.keys(node.slots)) slots[name] = <Outlet name={name} />;
  return (
    <Layout {...slots} params={paramsOf(node)}>
      {children}
    </Layout>
  );
}

async function buildSegment(
  node: PlanNode,
  rendering: Rendering,
  client: RouterState | undefined,
): Promise<SegmentPayload> {
  const key = segmentKey(node);
  const outlets: Record<string, OutletPayload> = {};

  if (node.leaf === 'page') {
    const Page = await component(node.files.page);
    outlets['children'] = {
      kind: 'segment',
      segment: {
        // Pages are rendered on every request, so their key never matches
        // and they are never reused.
        key: `${key}|page`,
        element:
          Page === undefined ? null : (
            <Page params={paramsOf(node)} searchParams={rendering.searchParams} />
          ),
        outlets: {},
      },
    };
  } else if (node.children !== null) {
    outlets['children'] = await buildOutlet(node.children, rendering, client?.outlets['children']);
  }
  for (const [name, slot] of Object.entries(node.slots)) {
    outlets[name] = await buildOutlet(slot, rendering, client?.outlets[name]);
  }

  // A layout the client shows for the same segment is not rendered again.
  if (client !== undefined && client.key === key) return { key, outlets };
  return { key, element: await levelElement(node), outlets };
}

async function buildOutlet(
  slot: PlanSlot,
  rendering: Rendering,
  client: RouterState | undefined,
): Promise<OutletPayload> {
  if (slot.kind === 'matched') {
    return { kind: 'segment', segment: await buildSegment(slot.node, rendering, client) };
  }
  // On a navigation an outlet the new URL does not address keeps showing
  // what it showed; only a full load falls back to the default.
  if (rendering.client !== undefined) return { kind: 'keep' };
  const Default = await component(slot.default ?? undefined);
  if (Default === undefined) return { kind: 'empty' };
  return { kind: 'default', key: `default:${String(slot.default)}`, element: <Default /> };
}

async function notFoundPayload(root: PlanNode): Promise<Payload> {
  const NotFound = await component(root.files['not-found']);
  const content = NotFound === undefined ? <p>This page could not be found.</p> : <NotFound />;
  return {
    root: {
      key: ':',
      element: await levelElement(root),
      outlets: {
        children: {
          kind: 'segment',
          segment: { key: ':|not-found', element: content, outlets: {} },
        },
      },
    },
  };
}

async function callRouteHandler(file: string, request: Request, params: Params): Promise<Response> {
  const module = (await load(file)) ?? {};
  const name = HTTP_METHODS.find((method) => method === request.method);
  let handler = name === undefined ? undefined : module[name];
  if (handler === undefined && request.method === 'HEAD') handler = module['GET'];
  if (typeof handler !== 'function') {
    const allowed = HTTP_METHODS.filter((method) => typeof module[method] === 'function');
    return new Response('Method Not Allowed\n', {
      status: 405,
      headers: { allow: allowed.join(', ') },
    });
  }
  return (handler as RouteHandler)(request, { params: Promise.resolve(params) });
}

function readRouterState(request: Request): RouterState | undefined {
  const header = request.headers.get(ROUTER_STATE_HEADER);
  if (header === null) return undefined;
  try {
    return JSON.parse(decodeURIComponent(header)) as RouterState;
  } catch {
    // A state the server cannot read only costs a full render.
    return undefined;
  }
}

export default async function handler(
  request: Request,
  context: ServerContext = {},
): Promise<Response> {
  const plan = context.route ?? null;
  const url = new URL(request.url);
  const wantsComponents = request.headers.get('accept')?.includes(COMPONENT_TYPE) === true;

  if (plan?.leaf === 'route') {
    const file = leafFile(plan.root);
    if (file === undefined) throw new Error('the resolved route handler has no file');
    return callRouteHandler(file, request, Object.fromEntries(plan.params));
  }

  const rendering: Rendering = {
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    client: wantsComponents ? readRouterState(request) : undefined,
  };
  const found = plan !== null && (wantsComponents || rendersOnFullLoad(plan.root));
  const payload: Payload = found
    ? { root: await buildSegment(plan.root, rendering, rendering.client) }
    : await notFoundPayload(plan?.root ?? rootOnly());
  const status = found ? 200 : 404;
  const stream = renderToReadableStream(payload);

  if (wantsComponents) {
    return new Response(stream, {
      status,
      headers: {
        'content-type': `${COMPONENT_TYPE};charset=utf-8`,
        vary: `accept, ${ROUTER_STATE_HEADER}`,
      },
    });
  }
  const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
  const html = await ssr.renderHtml(stream);
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html;charset=utf-8', vary: 'accept' },
  });
}

/** The root level alone, for rendering not-found when no plan exists. */
function rootOnly(): PlanNode {
  const root: PlanNode = {
    directory: '',
    files: {},
    segment: '',
    params: [],
    leaf: null,
    children: null,
    slots: {},
  };
  for (const file of files) {
    if (file.includes('/')) continue;
    const kind = file.slice(0, file.lastIndexOf('.')) as keyof PlanNode['files'];
    root.files[kind] = file;
  }
  return root;
}
