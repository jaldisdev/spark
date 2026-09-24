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

import { AsyncLocalStorage } from 'node:async_hooks';

import { renderToReadableStream } from '@vitejs/plugin-rsc/rsc';
import { Suspense, type ComponentType, type ReactNode } from 'react';
import { files, modules } from 'virtual:spark/routes';

import {
  MetadataFailure,
  renderMetadata,
  resolveMetadata,
  type MetadataLevel,
} from '../metadata.js';
import { interruptOf, type Interrupt } from '../navigation.js';
import type * as SsrEntry from './entry.ssr.js';
import type { OutletPayload, Payload, RouterState, SegmentPayload } from './payload.js';
import {
  leafFile,
  rendersOnFullLoad,
  type FileKind,
  type PlanNode,
  type PlanSlot,
  type ServerContext,
} from './plan.js';
import { Boundary, Outlet, type ErrorProps } from './segments.js';

const COMPONENT_TYPE = 'text/x-component';
const ROUTER_STATE_HEADER = 'spark-router-state';
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const CLIENT_REFERENCE = Symbol.for('react.client.reference');

/** Read by the server to build and check the route tree. */
export const routeFiles = files;

type Params = Record<string, unknown>;
type RouteHandler = (
  request: Request,
  context: { params: Promise<Params> },
) => Response | Promise<Response>;
type Component = ComponentType<Record<string, unknown>>;

/** Where something failed while rendering: which segment, and which part of it. */
type Failure = {
  key: string;
  part: 'layout' | 'page';
  interrupt: Interrupt | undefined;
  error: unknown;
};

/** Failures of the request being rendered, in the order they happened. */
const failures = new AsyncLocalStorage<Failure[]>();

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

function isClientReference(value: unknown): boolean {
  return (value as { $$typeof?: unknown }).$$typeof === CLIENT_REFERENCE;
}

/**
 * Renders a server component by calling it, so a throw can be attributed to
 * this segment: its children render on their own, later, and are not caught
 * here.
 */
async function Guarded({
  render,
  segment,
  part,
}: {
  render: () => ReactNode | Promise<ReactNode>;
  segment: string;
  part: Failure['part'];
}): Promise<ReactNode> {
  try {
    return await render();
  } catch (error) {
    failures.getStore()?.push({ key: segment, part, interrupt: interruptOf(error), error });
    throw error;
  }
}

function guard(
  Target: Component,
  props: Record<string, unknown>,
  segment: string,
  part: Failure['part'],
): ReactNode {
  // Client components render in the browser and cannot be called here.
  if (isClientReference(Target)) return <Target {...props} />;
  const render = () =>
    (Target as (props: Record<string, unknown>) => ReactNode | Promise<ReactNode>)(props);
  return <Guarded render={render} segment={segment} part={part} />;
}

function paramsOf(node: PlanNode): Promise<Params> {
  return Promise.resolve(Object.fromEntries(node.params));
}

function segmentKey(node: PlanNode): string {
  return `${node.directory}:${node.segment}`;
}

/** A boundary rendered in place of one outlet, after a failure. */
type Replacement = { owner: string; outlet: string; element: ReactNode };

type Rendering = {
  searchParams: Promise<Record<string, string>>;
  /** Document metadata, rendered with the page and hoisted into `<head>`. */
  head: ReactNode;
  /** The client's segments, for navigations; undefined on a full load. */
  client: RouterState | undefined;
  replacement: Replacement | undefined;
};

async function boundaryProps(node: PlanNode): Promise<Record<string, unknown> | undefined> {
  const [NotFound, Forbidden, Unauthorized, ErrorComponent] = await Promise.all([
    component(node.files['not-found']),
    component(node.files.forbidden),
    component(node.files.unauthorized),
    component(node.files.error),
  ]);
  if (![NotFound, Forbidden, Unauthorized, ErrorComponent].some((found) => found !== undefined))
    return undefined;
  if (ErrorComponent !== undefined && !isClientReference(ErrorComponent)) {
    throw new Error(
      `${String(node.files.error)} must be a client component: start it with 'use client'`,
    );
  }
  return {
    notFound: NotFound === undefined ? undefined : <NotFound />,
    forbidden: Forbidden === undefined ? undefined : <Forbidden />,
    unauthorized: Unauthorized === undefined ? undefined : <Unauthorized />,
    ErrorComponent,
  };
}

/** A level's own wrappers around its children: its template, then its boundaries, then its loading state. */
async function wrapChildren(node: PlanNode, children: ReactNode): Promise<ReactNode> {
  const [Loading, Template, boundaries] = await Promise.all([
    component(node.files.loading),
    component(node.files.template),
    boundaryProps(node),
  ]);
  let wrapped = children;
  if (Loading !== undefined) wrapped = <Suspense fallback={<Loading />}>{wrapped}</Suspense>;
  if (boundaries !== undefined) wrapped = <Boundary {...boundaries}>{wrapped}</Boundary>;
  if (Template !== undefined) wrapped = <Template>{wrapped}</Template>;
  return wrapped;
}

async function levelElement(node: PlanNode): Promise<ReactNode> {
  const children = await wrapChildren(node, <Outlet name="children" />);
  const Layout = await component(node.files.layout);
  if (Layout === undefined) return children;
  const props: Record<string, unknown> = { params: paramsOf(node), children };
  for (const name of Object.keys(node.slots)) props[name] = <Outlet name={name} />;
  return guard(Layout, props, segmentKey(node), 'layout');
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
        element: (
          <>
            {rendering.head}
            {Page === undefined
              ? null
              : guard(
                  Page,
                  { params: paramsOf(node), searchParams: rendering.searchParams },
                  key,
                  'page',
                )}
          </>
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

  const replacement = rendering.replacement;
  if (replacement?.owner === key) {
    outlets[replacement.outlet] = {
      kind: 'default',
      key: 'boundary',
      element: (
        <>
          {rendering.head}
          {replacement.element}
        </>
      ),
    };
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

/** The path from the root to the segment with `key`: each level and the outlet taken. */
function pathTo(
  node: PlanNode,
  key: string,
): Array<{ node: PlanNode; outlet: string }> | undefined {
  if (segmentKey(node) === key) return [{ node, outlet: 'children' }];
  const outlets: Array<[string, PlanSlot | null]> = [
    ['children', node.children],
    ...Object.entries(node.slots),
  ];
  for (const [name, slot] of outlets) {
    if (slot?.kind !== 'matched') continue;
    const below = pathTo(slot.node, key);
    if (below !== undefined) return [{ node, outlet: name }, ...below];
  }
  return undefined;
}

function boundaryFile(interrupt: Interrupt | undefined): FileKind {
  if (interrupt?.kind === 'http') {
    if (interrupt.status === 404) return 'not-found';
    if (interrupt.status === 403) return 'forbidden';
    if (interrupt.status === 401) return 'unauthorized';
  }
  return 'error';
}

const REASONS: Record<number, string> = {
  401: 'You need to sign in to see this page.',
  403: 'You may not see this page.',
  404: 'This page could not be found.',
  500: 'Something went wrong.',
};

function plainError(status: number, message: string | undefined): ReactNode {
  return (
    <main>
      <h1>{status}</h1>
      <p>{message ?? REASONS[status] ?? 'The request could not be answered.'}</p>
    </main>
  );
}

function statusOf(failure: Pick<Failure, 'interrupt'>): number {
  return failure.interrupt?.kind === 'http' ? failure.interrupt.status : 500;
}

/**
 * Where the boundary for a failure goes: the deepest level at or above the
 * failing page (strictly above a failing layout, whose boundary sits outside
 * it) that has the matching file; error pages fall back to `error.tsx`.
 */
async function replacementFor(root: PlanNode, failure: Failure): Promise<Replacement | undefined> {
  const path = pathTo(root, failure.key) ?? [{ node: root, outlet: 'children' }];
  const candidates = failure.part === 'layout' ? path.slice(0, -1) : path;
  const status = statusOf(failure);
  const message = failure.interrupt?.kind === 'http' ? failure.interrupt.message : undefined;
  const wanted = boundaryFile(failure.interrupt);
  for (const kind of wanted === 'error' ? (['error'] as const) : ([wanted, 'error'] as const)) {
    for (const { node, outlet } of [...candidates].reverse()) {
      const Found = await component(node.files[kind]);
      if (Found === undefined) continue;
      const props: ErrorProps = { status, message, digest: undefined };
      return {
        owner: segmentKey(node),
        outlet,
        element: kind === 'error' ? <Found {...props} /> : <Found />,
      };
    }
  }
  const top = candidates[0];
  if (top === undefined) return undefined;
  return { owner: segmentKey(top.node), outlet: top.outlet, element: plainError(status, message) };
}

/** The layouts and the page along the `children` path, whose metadata merges. */
async function metadataLevels(
  root: PlanNode,
  searchParams: Promise<Record<string, string>>,
  withPage: boolean,
): Promise<MetadataLevel[]> {
  const levels: MetadataLevel[] = [];
  let node: PlanNode | undefined = root;
  while (node !== undefined) {
    const params = paramsOf(node);
    const layout = await load(node.files.layout);
    if (layout !== undefined) {
      levels.push({ key: segmentKey(node), part: 'layout', module: layout, props: { params } });
    }
    if (withPage && node.leaf === 'page') {
      const page = await load(node.files.page);
      if (page !== undefined) {
        levels.push({
          key: segmentKey(node),
          part: 'page',
          module: page,
          props: { params, searchParams },
        });
      }
    }
    node = node.children?.kind === 'matched' ? node.children.node : undefined;
  }
  return levels;
}

async function resolveHead(levels: MetadataLevel[]): Promise<ReactNode> {
  const { metadata, viewport } = await resolveMetadata(levels);
  return renderMetadata(metadata, viewport);
}

/** The metadata of the root layout alone, for pages that replace the plan. */
async function rootHead(root: PlanNode): Promise<ReactNode> {
  try {
    return await resolveHead(
      await metadataLevels({ ...root, children: null }, Promise.resolve({}), false),
    );
  } catch (error) {
    console.error('the root metadata failed while rendering an error page:', error);
    return null;
  }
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
  try {
    return await (handler as RouteHandler)(request, { params: Promise.resolve(params) });
  } catch (error) {
    const interrupt = interruptOf(error);
    if (interrupt?.kind === 'redirect') return redirectResponse(interrupt);
    if (interrupt?.kind === 'http')
      return new Response(interrupt.message ?? null, { status: interrupt.status });
    throw error;
  }
}

function redirectResponse(interrupt: Extract<Interrupt, { kind: 'redirect' }>): Response {
  return new Response(null, {
    status: interrupt.status,
    headers: { location: interrupt.location },
  });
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

function renderPayload(payload: Payload): ReadableStream<Uint8Array> {
  return renderToReadableStream(payload, {
    onError(error: unknown) {
      if (interruptOf(error) === undefined) console.error(error);
      const digest = (error as { digest?: unknown } | null)?.digest;
      return typeof digest === 'string' ? digest : undefined;
    },
  });
}

const NOINDEX = new TextEncoder().encode('<meta name="robots" content="noindex">');

/**
 * Once the shell is sent its status stands; a failure after that still renders
 * its boundary in the browser, and the page asks not to be indexed.
 */
function markLateFailures(
  html: ReadableStream<Uint8Array>,
  recorded: Failure[],
  before: number,
): ReadableStream<Uint8Array> {
  return html.pipeThrough(
    new TransformStream({
      flush(controller) {
        if (recorded.length > before) controller.enqueue(NOINDEX);
      },
    }),
  );
}

async function renderHtml(payload: Payload): Promise<ReadableStream<Uint8Array>> {
  const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
  return ssr.renderHtml(renderPayload(payload));
}

function htmlResponse(body: ReadableStream<Uint8Array> | string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html;charset=utf-8', vary: 'accept' },
  });
}

/** A full page whose shell failed: answer with a redirect or the right boundary. */
async function recover(failure: Failure, root: PlanNode, rendering: Rendering): Promise<Response> {
  if (failure.interrupt?.kind === 'redirect') return redirectResponse(failure.interrupt);
  const status = statusOf(failure);

  if (failure.part === 'layout' && failure.key === segmentKey(root)) {
    const GlobalError = await component(root.files['global-error']);
    if (GlobalError === undefined) {
      return htmlResponse(
        `<!DOCTYPE html><html><body><h1>${String(status)}</h1></body></html>`,
        status,
      );
    }
    const message = failure.interrupt?.kind === 'http' ? failure.interrupt.message : undefined;
    const payload: Payload = {
      root: {
        key: 'global-error',
        element: <GlobalError status={status} message={message} />,
        outlets: {},
      },
    };
    return htmlResponse(await renderHtml(payload), status);
  }

  const replacement = await replacementFor(root, failure);
  const head = await rootHead(root);
  const payload: Payload = {
    root: await buildSegment(root, { ...rendering, head, replacement }, undefined),
  };
  try {
    return htmlResponse(await renderHtml(payload), status);
  } catch (error) {
    console.error('rendering the error boundary failed too:', error);
    return htmlResponse(
      `<!DOCTYPE html><html><body><h1>${String(status)}</h1></body></html>`,
      status,
    );
  }
}

export default function handler(request: Request, context: ServerContext = {}): Promise<Response> {
  return failures.run([], () => respond(request, context));
}

async function respond(request: Request, context: ServerContext): Promise<Response> {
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
    head: null,
    client: wantsComponents ? readRouterState(request) : undefined,
    replacement: undefined,
  };
  const root = plan?.root ?? rootOnly();
  const found = plan !== null && (wantsComponents || rendersOnFullLoad(plan.root));
  if (found) {
    try {
      rendering.head = await resolveHead(
        await metadataLevels(plan.root, rendering.searchParams, true),
      );
    } catch (error) {
      if (!(error instanceof MetadataFailure)) throw error;
      // A `generateMetadata` that throws fails its segment like a page would.
      const failure: Failure = {
        key: error.level.key,
        part: error.level.part,
        interrupt: interruptOf(error.reason),
        error: error.reason,
      };
      if (!wantsComponents) return recover(failure, plan.root, rendering);
      if (failure.interrupt?.kind === 'redirect') return redirectResponse(failure.interrupt);
      const replacement = await replacementFor(plan.root, failure);
      const head = await rootHead(plan.root);
      const payload: Payload = {
        root: await buildSegment(plan.root, { ...rendering, head, replacement }, undefined),
      };
      return new Response(renderPayload(payload), {
        status: statusOf(failure),
        headers: {
          'content-type': `${COMPONENT_TYPE};charset=utf-8`,
          vary: `accept, ${ROUTER_STATE_HEADER}`,
        },
      });
    }
  }
  const notFound: Failure = {
    key: segmentKey(root),
    part: 'page',
    interrupt: { kind: 'http', status: 404, message: undefined },
    error: undefined,
  };

  if (wantsComponents) {
    // Navigations stream right away; boundaries in the browser handle what
    // fails, and the client router follows redirects.
    const payload: Payload = found
      ? { root: await buildSegment(plan.root, rendering, rendering.client) }
      : {
          root: await buildSegment(
            root,
            {
              ...rendering,
              head: await rootHead(root),
              replacement: await replacementFor(root, notFound),
            },
            undefined,
          ),
        };
    return new Response(renderPayload(payload), {
      status: found ? 200 : 404,
      headers: {
        'content-type': `${COMPONENT_TYPE};charset=utf-8`,
        vary: `accept, ${ROUTER_STATE_HEADER}`,
      },
    });
  }

  if (!found) return recover(notFound, root, rendering);

  const recorded = failures.getStore() ?? [];
  const payload: Payload = { root: await buildSegment(plan.root, rendering, undefined) };
  let html: ReadableStream<Uint8Array> | undefined;
  let shellError: unknown;
  try {
    html = await renderHtml(payload);
  } catch (error) {
    shellError = error;
  }
  const early = recorded[0];
  if (early !== undefined) {
    if (html !== undefined) await html.cancel();
    return recover(early, plan.root, rendering);
  }
  if (html === undefined) {
    return recover(
      { key: segmentKey(plan.root), part: 'page', interrupt: undefined, error: shellError },
      plan.root,
      rendering,
    );
  }
  return htmlResponse(markLateFailures(html, recorded, recorded.length), 200);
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

/**
 * A complete page for `status`, from `global-error.tsx`, written at build time
 * for the server to send when JavaScript itself cannot answer.
 */
export async function renderStaticError(status: number): Promise<string> {
  const root = rootOnly();
  const GlobalError = await component(root.files['global-error']);
  const element =
    GlobalError === undefined ? (
      <html lang="en">
        <body>
          {plainError(
            status,
            status === 503 ? 'The service is unavailable. Please try again shortly.' : undefined,
          )}
        </body>
      </html>
    ) : (
      <GlobalError status={status} message={undefined} />
    );
  const html = await renderHtml({ root: { key: 'static-error', element, outlets: {} } });
  return new Response(html).text();
}
