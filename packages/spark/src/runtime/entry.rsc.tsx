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
import type { ComponentType, ReactNode } from 'react';
import { files, modules } from 'virtual:spark/routes';

import type * as SsrEntry from './entry.ssr.js';
import {
  leafFile,
  rendersOnFullLoad,
  type PlanNode,
  type PlanSlot,
  type ServerContext,
} from './plan.js';

const COMPONENT_TYPE = 'text/x-component';
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

/** Read by the server to build and check the route tree. */
export const routeFiles = files;

type Params = Record<string, string>;
type RouteProps = { params: Promise<Params>; searchParams: Promise<Record<string, string>> };
type RouteHandler = (
  request: Request,
  context: { params: Promise<Params> },
) => Response | Promise<Response>;

async function load(file: string | undefined): Promise<Record<string, unknown> | undefined> {
  if (file === undefined) return undefined;
  const loader = modules[file];
  if (loader === undefined) throw new Error(`the route file ${file} is missing from the bundle`);
  return loader();
}

async function component(
  file: string | undefined,
): Promise<ComponentType<Record<string, unknown>> | undefined> {
  const module = await load(file);
  if (module === undefined) return undefined;
  const exported = module['default'];
  if (typeof exported !== 'function')
    throw new Error(`${String(file)} must export a component as its default`);
  return exported as ComponentType<Record<string, unknown>>;
}

async function renderSlot(slot: PlanSlot, props: RouteProps): Promise<ReactNode> {
  if (slot.kind === 'matched') return renderNode(slot.node, props);
  const Default = await component(slot.default ?? undefined);
  return Default === undefined ? null : <Default {...props} />;
}

async function renderNode(node: PlanNode, props: RouteProps): Promise<ReactNode> {
  let content: ReactNode = null;
  if (node.leaf === 'page') {
    const Page = await component(node.files.page);
    content = Page === undefined ? null : <Page {...props} />;
  } else if (node.children !== null) {
    content = await renderSlot(node.children, props);
  }

  const slotProps: Record<string, ReactNode> = {};
  for (const [name, slot] of Object.entries(node.slots)) {
    slotProps[name] = await renderSlot(slot, props);
  }
  const Layout = await component(node.files.layout);
  if (Layout === undefined) return content;
  return (
    <Layout {...slotProps} params={props.params}>
      {content}
    </Layout>
  );
}

async function renderNotFound(root: PlanNode | undefined): Promise<ReactNode> {
  const NotFound = await component(root?.files['not-found']);
  const content = NotFound === undefined ? <p>This page could not be found.</p> : <NotFound />;
  const Layout = await component(root?.files.layout);
  return Layout === undefined ? content : <Layout params={Promise.resolve({})}>{content}</Layout>;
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

export default async function handler(
  request: Request,
  context: ServerContext = {},
): Promise<Response> {
  const plan = context.route ?? null;
  const url = new URL(request.url);
  const wantsComponents = request.headers.get('accept')?.includes(COMPONENT_TYPE) === true;
  const params: Params = Object.fromEntries(plan?.params ?? []);

  if (plan?.leaf === 'route') {
    const file = leafFile(plan.root);
    if (file === undefined) throw new Error('the resolved route handler has no file');
    return callRouteHandler(file, request, params);
  }

  const props: RouteProps = {
    params: Promise.resolve(params),
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
  };
  const found = plan !== null && (wantsComponents || rendersOnFullLoad(plan.root));
  // The routes directory itself is the root of every plan, so its layout and
  // not-found page are known even when nothing matched.
  const root = plan?.root ?? rootOnly();
  const tree = found ? await renderNode(plan.root, props) : await renderNotFound(root);
  const status = found ? 200 : 404;
  const payload = renderToReadableStream(tree);

  if (wantsComponents) {
    return new Response(payload, {
      status,
      headers: { 'content-type': `${COMPONENT_TYPE};charset=utf-8`, vary: 'accept' },
    });
  }
  const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
  const html = await ssr.renderHtml(payload);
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
