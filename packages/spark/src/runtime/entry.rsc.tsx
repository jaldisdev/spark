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

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  createTemporaryReferenceSet,
  decodeAction,
  decodeFormState,
  decodeReply,
  loadServerAction,
  renderToReadableStream,
} from '@vitejs/plugin-rsc/rsc';
import { prerender as prerenderPayload } from '@vitejs/plugin-rsc/rsc/static';
import { Fragment, Suspense, isValidElement, type ComponentType, type ReactNode } from 'react';
import { files, hosts, modules } from 'virtual:spark/routes';

import {
  MetadataFailure,
  renderMetadata,
  resolveMetadata,
  type MetadataLevel,
} from '../metadata.js';
import { interruptOf, type Interrupt } from '../interrupts.js';
import { registeredFonts } from '../font.js';
import type * as SsrEntry from './entry.ssr.js';
import type {
  ActionResult,
  OutletPayload,
  Payload,
  RouterState,
  SegmentPayload,
} from './payload.js';
import {
  DIMENSIONS_HEADER,
  FROM_HEADER,
  INTERCEPTED_HEADER,
  dimensionsFingerprint,
  slotId,
} from './payload.js';
import {
  interceptingSlot,
  leafFile,
  rendersOnFullLoad,
  type StoredShell,
  type FileKind,
  type Plan,
  type PlanNode,
  type PlanSlot,
  type ServerContext,
} from './plan.js';
import { installDataCache } from './fetch-cache.js';
import { resolveRoute, runMiddleware, scopedMiddleware } from './middleware.js';
import { href } from '../routes.js';
import { reportServerError, withDevErrors } from './report.js';
import { bodyOf, encodeBody } from './use-cache.js';
import {
  createRequestStore,
  hole,
  installShellGuards,
  requestStorage,
  unguarded,
  withCookies,
  type RequestStore,
} from './request.js';
import { DefaultError, DefaultErrorDocument } from './default-error.js';
import { Boundary, Outlet, type ErrorProps } from './segments.js';

installDataCache();
installShellGuards();

const COMPONENT_TYPE = 'text/x-component';
const ROUTER_STATE_HEADER = 'spark-router-state';
/** The parallel routes a navigation dismisses: their `slotId`s, URI-encoded and comma-separated. */
const DISMISS_HEADER = 'spark-dismiss';

const COMPONENT_VARY = [
  'accept',
  ROUTER_STATE_HEADER,
  'spark-refresh',
  DIMENSIONS_HEADER,
  DISMISS_HEADER,
  FROM_HEADER,
  INTERCEPTED_HEADER,
].join(', ');
const HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const CLIENT_REFERENCE = Symbol.for('react.client.reference');

/** Read by the server to build and check the route tree. */
export const routeFiles = files;

type Params = Record<string, unknown>;

/** Query parameters: a name given more than once maps to all its values. */
type SearchParams = Record<string, string | string[]>;

function searchParamsOf(url: URL): SearchParams {
  const values: SearchParams = {};
  for (const name of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(name);
    values[name] = all.length === 1 ? (all[0] ?? '') : all;
  }
  return values;
}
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
    return await withoutStylesheetWrapper(await render());
  } catch (error) {
    failures.getStore()?.push({ key: segment, part, interrupt: interruptOf(error), error });
    throw error;
  }
}

/**
 * A module that imports stylesheets has its components wrapped by the build:
 * the wrapper answers `<><Stylesheets /><Component {...props} /></>` without
 * calling the component, which would then render outside its guard and its
 * interrupts decide nothing. The component is rendered here instead.
 */
async function withoutStylesheetWrapper(node: ReactNode): Promise<ReactNode> {
  if (!isValidElement<{ children?: unknown }>(node) || node.type !== Fragment) return node;
  const children = node.props.children;
  if (!Array.isArray(children) || children.length !== 2) return node;
  const [stylesheets, wrapped] = children as [unknown, unknown];
  if (!isValidElement<Record<string, unknown>>(wrapped)) return node;
  const Wrapped = wrapped.type;
  if (typeof Wrapped !== 'function' || isClientReference(Wrapped)) return node;
  const rendered = await (
    Wrapped as (props: Record<string, unknown>) => ReactNode | Promise<ReactNode>
  )(wrapped.props);
  return (
    <>
      {stylesheets as ReactNode}
      {rendered}
    </>
  );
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
  const store = requestStorage.getStore();
  if (store?.genericShell === true) {
    // The head is shared by every URL of the route: it cannot use them.
    return store.shellMetadata
      ? refused<Params>('params', 'the shell every URL of a route shares')
      : hole();
  }
  return Promise.resolve(Object.fromEntries(node.params));
}

function segmentKey(node: PlanNode): string {
  return `${node.directory}:${node.segment}`;
}

/** A boundary rendered in place of one outlet, after a failure. */
type Replacement = { owner: string; outlet: string; element: ReactNode };

type Rendering = {
  searchParams: Promise<SearchParams>;
  /** Document metadata, rendered with the page and hoisted into `<head>`. */
  head: ReactNode;
  /** The client's segments, for navigations; undefined on a full load. */
  client: RouterState | undefined;
  /** Render every layout again, as `router.refresh()` asks. */
  refresh: boolean;
  replacement: Replacement | undefined;
  /** What fills a layout's `children` the URL leaves empty: a modal's background, by layout. */
  backgrounds: Map<string, PlanSlot>;
  /** Parallel routes being dismissed, by `slotId`, which fall back to their defaults. */
  dismissed: ReadonlySet<string>;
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
  const routeShell = requestStorage.getStore()?.routeShell === true;
  const shellKey = (suffix: string): { shellKey?: string } =>
    routeShell ? { shellKey: `${node.directory}${suffix}` } : {};

  if (node.leaf === 'page') {
    const Page = await component(node.files.page);
    outlets['children'] = {
      kind: 'segment',
      segment: {
        // Pages are rendered on every request, so their key never matches
        // and they are never reused.
        key: `${key}|page`,
        ...shellKey('|page'),
        element:
          Page === undefined
            ? null
            : guard(
                Page,
                { params: paramsOf(node), searchParams: rendering.searchParams },
                key,
                'page',
              ),
        outlets: {},
      },
    };
  } else if (node.children !== null) {
    outlets['children'] = await buildOutlet(
      node,
      'children',
      node.children,
      rendering,
      client?.outlets['children'],
    );
  }
  for (const [name, slot] of Object.entries(node.slots)) {
    outlets[name] = await buildOutlet(node, name, slot, rendering, client?.outlets[name]);
  }

  const replacement = rendering.replacement;
  if (replacement?.owner === key) {
    outlets[replacement.outlet] = {
      kind: 'default',
      key: 'boundary',
      element: replacement.element,
    };
  }

  // A layout the client shows for the same segment is not rendered again.
  const value = node.segment === '' ? {} : { value: node.segment };
  if (client !== undefined && client.key === key && !rendering.refresh)
    return { key, ...shellKey(''), ...value, outlets };
  return { key, ...shellKey(''), ...value, element: await levelElement(node), outlets };
}

async function buildOutlet(
  owner: PlanNode,
  name: string,
  slot: PlanSlot,
  rendering: Rendering,
  client: RouterState | undefined,
): Promise<OutletPayload> {
  if (slot.kind === 'matched') {
    return { kind: 'segment', segment: await buildSegment(slot.node, rendering, client) };
  }
  // A modal's background fills the layout's page when the browser shows
  // nothing of it yet: on a full load, or arriving from elsewhere.
  const background = name === 'children' ? rendering.backgrounds.get(segmentKey(owner)) : undefined;
  if (background !== undefined && client === undefined) {
    return buildOutlet(owner, name, background, rendering, undefined);
  }
  // On a navigation an outlet the new URL does not address keeps showing
  // what it showed; only a full load, or dismissing it, falls back to the default.
  if (rendering.client !== undefined && !rendering.dismissed.has(slotId(segmentKey(owner), name)))
    return { kind: 'keep' };
  const Default = await component(slot.default ?? undefined);
  if (Default === undefined) return { kind: 'empty' };
  // A default stands in at its owner's level, so it sees the owner's parameters.
  return {
    kind: 'default',
    key: `default:${String(slot.default)}`,
    element: <Default params={paramsOf(owner)} />,
  };
}

/** The URL of a level: the segments above and including it, without groups. */
function urlOf(path: Array<{ node: PlanNode }>): string {
  const segments = path
    .map(({ node }) => node.segment)
    .filter((segment) => segment !== '' && !segment.startsWith('(') && !segment.startsWith('@'));
  return `/${segments.join('/')}`;
}

/**
 * The `background` a slot's route declares: the page's, or else the one of
 * the deepest layout on its way there, so a layout can name it for every
 * page below.
 */
async function declaredBackground(
  node: PlanNode,
): Promise<{ declared: unknown; file: string | undefined }> {
  let found: { declared: unknown; file: string | undefined } = {
    declared: undefined,
    file: leafFile(node),
  };
  let level: PlanNode | undefined = node;
  while (level !== undefined) {
    const files = [level.files.layout, level.leaf === 'page' ? level.files.page : undefined];
    for (const file of files) {
      if (file === undefined) continue;
      const declared = (await load(file))?.['background'];
      if (declared !== undefined) found = { declared, file };
    }
    level = level.children?.kind === 'matched' ? level.children.node : undefined;
  }
  return found;
}

/**
 * The parallel routes the URL fills (other than `children`): where
 * dismissing each leads, and the backgrounds their pages declare for the
 * layouts whose page the URL leaves empty.
 */
async function openSlots(
  plan: Plan,
): Promise<{ dismiss: Record<string, string>; backgrounds: Map<string, PlanSlot> }> {
  const dismiss: Record<string, string> = {};
  const backgrounds = new Map<string, PlanSlot>();
  const params = Object.fromEntries(plan.params);
  const visit = async (node: PlanNode): Promise<void> => {
    for (const [name, slot] of Object.entries(node.slots)) {
      if (slot.kind !== 'matched') continue;
      const { declared, file } = await declaredBackground(slot.node);
      if (declared !== undefined && (typeof declared !== 'string' || !declared.startsWith('/'))) {
        throw new Error(
          `the background of ${String(file)} must be a route pattern such as '/photos'`,
        );
      }
      const owner = pathTo(plan.root, segmentKey(node)) ?? [];
      const id = slotId(segmentKey(node), name);
      if (declared === undefined) {
        dismiss[id] = urlOf(owner);
        continue;
      }
      // `href` fills the pattern's parameters from those of the URL.
      const target = href(declared as never, params as never);
      dismiss[id] = target;
      if (node.children?.kind !== 'unmatched') continue;
      const ownerKey = segmentKey(node);
      // In the tree this page is from, which `host` names unless it is the default
      const resolved = resolveRoute(target, plan.host);
      const below = resolved === null ? undefined : pathTo(resolved.root, ownerKey);
      const children = below?.[below.length - 1]?.node.children;
      if (children?.kind !== 'matched') {
        throw new Error(
          `the background ${target} of ${String(file)} does not show a page in ${node.directory}`,
        );
      }
      backgrounds.set(ownerKey, children);
    }
    for (const slot of [node.children, ...Object.values(node.slots)]) {
      if (slot?.kind === 'matched') await visit(slot.node);
    }
  };
  await visit(plan.root);
  return { dismiss, backgrounds };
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
  return {
    owner: segmentKey(top.node),
    outlet: top.outlet,
    element: <DefaultError status={status} message={message} />,
  };
}

/** The layouts and the page along the `children` path, whose metadata merges. */
async function metadataLevels(
  root: PlanNode,
  searchParams: Promise<SearchParams>,
  withPage: boolean,
): Promise<MetadataLevel[]> {
  const levels: MetadataLevel[] = [];
  const slots: PlanNode[] = [];
  const visit = async (start: PlanNode): Promise<void> => {
    let node: PlanNode | undefined = start;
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
      for (const slot of Object.values(node.slots)) {
        if (slot.kind === 'matched') slots.push(slot.node);
      }
      node = node.children?.kind === 'matched' ? node.children.node : undefined;
    }
  };
  await visit(root);
  // The parallel routes the URL fills come after the page: what a modal open
  // over it says about itself, its title above all, wins while it is open.
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot !== undefined) await visit(slot);
  }
  return levels;
}

async function resolveHead(levels: MetadataLevel[]): Promise<ReactNode> {
  const { metadata, viewport } = await resolveMetadata(levels);
  return (
    <>
      {renderMetadata(metadata, viewport)}
      {registeredFonts().map((font) => font.styles)}
    </>
  );
}

/** The metadata of the root layout alone, for pages that replace the plan. */
async function rootHead(root: PlanNode): Promise<ReactNode> {
  try {
    return await resolveHead(
      await metadataLevels({ ...root, children: null, slots: {} }, Promise.resolve({}), false),
    );
  } catch (error) {
    reportServerError(error, 'the root metadata failed while rendering an error page');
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

/**
 * The parallel routes a navigation closes: those it asks to dismiss, and an
 * intercepting route open in the browser that the new URL does not answer
 * in the same place.
 */
function readDismissed(request: Request, plan: Plan | null): Set<string> {
  const dismissed = new Set<string>();
  for (const encoded of (request.headers.get(DISMISS_HEADER) ?? '').split(',')) {
    const slot = decodeSlot(encoded);
    if (slot !== undefined) dismissed.add(slot);
  }
  const open = decodeSlot(request.headers.get(INTERCEPTED_HEADER) ?? '');
  if (open !== undefined && open !== interceptedSlotId(plan)) dismissed.add(open);
  return dismissed;
}

function decodeSlot(encoded: string): string | undefined {
  if (encoded === '') return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    // A slot the server cannot read stays open, as without the header.
    return undefined;
  }
}

function interceptedSlotId(plan: Plan | null): string | undefined {
  const slot = plan === null ? undefined : interceptingSlot(plan);
  return slot === undefined ? undefined : slotId(segmentKey(slot.owner), slot.name);
}

/** The page's root segment, carrying the page's head. */
function withHead(root: SegmentPayload, head: ReactNode): SegmentPayload {
  return { ...root, head };
}

/**
 * The build of the browser code, which the server puts in `process.env`;
 * absent in development and wherever the bundle runs outside the server.
 */
function buildId(): string | undefined {
  return typeof process === 'undefined' ? undefined : process.env['SPARK_BUILD_ID'];
}

/**
 * Every payload says where it was rendered for, so the navigation hooks
 * answer the same during server rendering and in the browser.
 */
function located(payload: Payload): Payload {
  const store = requestStorage.getStore();
  const location = store?.location;
  const dimensions = dimensionsFingerprint(store?.dimensions ?? {});
  const build = buildId();
  return {
    ...payload,
    ...(payload.location === undefined && location !== undefined ? { location } : {}),
    ...(dimensions === '' ? {} : { dimensions }),
    ...(build === undefined ? {} : { build }),
  };
}

function renderPayload(
  payload: Payload,
  temporaryReferences?: ReturnType<typeof createTemporaryReferenceSet>,
): ReadableStream<Uint8Array> {
  // Starting the render is framework work, which static shells do not guard.
  return unguarded(() =>
    renderToReadableStream(located(payload), {
      temporaryReferences,
      onError(error: unknown) {
        if (interruptOf(error) === undefined) reportServerError(error);
        const digest = (error as { digest?: unknown } | null)?.digest;
        return typeof digest === 'string' ? digest : undefined;
      },
    }),
  );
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
  const html = await ssr.renderHtml(renderPayload(payload), { formState: payload.formState });
  const store = requestStorage.getStore();
  return import.meta.env.DEV && store !== undefined
    ? withDevErrors(html, store.errors, store.shellCheck)
    : html;
}

function htmlResponse(body: ReadableStream<Uint8Array> | string, status: number): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html;charset=utf-8', vary: 'accept' },
  });
}

/**
 * The failure that decides a response whose shell failed: the one highest in
 * the tree, a layout before its own page, an interrupt before an error. Layouts and pages render at the
 * same time, so a page may fail before the layout above it has decided, and
 * a layout guarding its pages must still have the last word.
 */
function outermost(recorded: readonly Failure[], root: PlanNode): Failure | undefined {
  // At one place, an interrupt is a decision and an error more often what it
  // was guarding against, such as metadata assuming the visitor it turns away.
  const rank = (failure: Failure): number =>
    4 * (pathTo(root, failure.key)?.length ?? 0) +
    (failure.part === 'layout' ? 0 : 2) +
    (failure.interrupt === undefined ? 1 : 0);
  return recorded.reduce<Failure | undefined>(
    (best, failure) => (best === undefined || rank(failure) < rank(best) ? failure : best),
    undefined,
  );
}

/** A full page whose shell failed: answer with a redirect or the right boundary. */
async function recover(failure: Failure, root: PlanNode, rendering: Rendering): Promise<Response> {
  if (failure.interrupt?.kind === 'redirect') return redirectResponse(failure.interrupt);
  const status = statusOf(failure);

  if (failure.part === 'layout' && failure.key === segmentKey(root)) {
    const GlobalError = await component(root.files['global-error']);
    const message = failure.interrupt?.kind === 'http' ? failure.interrupt.message : undefined;
    const payload: Payload = {
      root: {
        key: 'global-error',
        element:
          GlobalError === undefined ? (
            <DefaultErrorDocument status={status} message={message} />
          ) : (
            <GlobalError status={status} message={message} />
          ),
        outlets: {},
      },
    };
    return htmlResponse(await renderHtml(payload), status);
  }

  const replacement = await replacementFor(root, failure);
  const head = await rootHead(root);
  const payload: Payload = {
    root: withHead(await buildSegment(root, { ...rendering, replacement }, undefined), head),
  };
  try {
    return htmlResponse(await renderHtml(payload), status);
  } catch (error) {
    reportServerError(error, 'rendering the error boundary failed too');
    return htmlResponse(
      `<!DOCTYPE html><html><body><h1>${String(status)}</h1></body></html>`,
      status,
    );
  }
}

/**
 * A page rendered to be kept: rendered in full before it is answered, so the
 * answer can say which data it showed (`spark-prerender-tags`), how long it
 * stays fresh (`spark-prerender-revalidate`) and how long browsers may keep
 * it (`spark-prerender-stale`).
 */
async function prerendered(
  request: Request,
  context: ServerContext,
  store: RequestStore,
): Promise<Response> {
  const response = await requestStorage.run(store, () =>
    failures.run([], () =>
      store.shell
        ? respond(request, context, store)
        : runMiddleware(request, context, store, load, (routed, routedContext) =>
            respond(routed, routedContext, store),
          ),
    ),
  );
  const body = await response.arrayBuffer();
  const headers = new Headers(response.headers);
  headers.set('spark-prerender-tags', JSON.stringify([...store.tags]));
  if (store.revalidate !== undefined) {
    headers.set('spark-prerender-revalidate', String(store.revalidate));
  }
  if (store.stale !== undefined) {
    headers.set('spark-prerender-stale', String(Math.floor(store.stale)));
  }
  return new Response(body, { status: response.status, headers });
}

/**
 * The search parameters of a prerendered page: there are none to read. A
 * thenable rather than a rejected promise, so nothing is reported unless the
 * page awaits it.
 */
function refusedSearchParams(file: string): Promise<SearchParams> {
  return refused(
    'searchParams',
    `${file}, which is prerendered: it is rendered once, for every visitor`,
  );
}

/**
 * The search parameters of a static shell: a hole, recorded as one only once
 * the page awaits them, since every page is handed them.
 */
function searchParamsHole(store: RequestStore): Promise<SearchParams> {
  const waiting = {
    then() {
      store.holes.add('searchParams');
    },
  };
  // Pages only ever await it, which needs nothing but `then`.
  return waiting as unknown as Promise<SearchParams>;
}

/**
 * What `name` gives where it cannot be known: a thenable rather than a
 * rejected promise, so nothing is reported unless it is awaited.
 */
function refused<T>(name: string, where: string): Promise<T> {
  const refusal = {
    then(_resolve: unknown, reject?: (reason: Error) => void) {
      reject?.(new Error(`${name} vary per request, but are read by ${where}`));
    },
  };
  // Pages only ever await it, which needs nothing but `then`.
  return refusal as unknown as Promise<T>;
}

/** Where `spark build` asks for the pages to prerender. */
const PRERENDER_TARGETS = '/__spark/prerender';

/**
 * The pattern of a page file: its directories without groups, and without
 * the tree's directory when hosts are configured.
 */
function pagePattern(file: string): string {
  const directories = file.split('/').slice(Object.keys(hosts).length === 0 ? 0 : 1, -1);
  return `/${directories.filter((part) => !/^\(.*\)$/.test(part)).join('/')}`;
}

/**
 * A page to prerender: its path, and the host it is for in a host's tree.
 * With `route`, the shell every URL of that route shares, rendered at `path`.
 */
type PrerenderTarget = { path: string; host?: string; route?: string };

/** Marks a client router's prefetch. */
const PREFETCH_HEADER = 'spark-prefetch';
/** Marks a payload that is only a page's shell, its holes never arriving. */
const SHELL_PAYLOAD_HEADER = 'spark-shell';

/** Marks the prerender request for the shell every URL of a route shares. */
const ROUTE_SHELL_HEADER = 'spark-route-shell';

/** The URLs of every page that exports `prerender = true`. */
async function prerenderTargets(): Promise<PrerenderTarget[]> {
  const targets: PrerenderTarget[] = [];
  if (!CACHE_COMPONENTS) {
    for (const file of files) {
      if (!/(?:^|\/)(?:page|layout)\.[jt]sx?$/.test(file)) continue;
      if ((await load(file))?.['ensureStatic'] !== undefined) {
        throw new Error(
          `${file} exports ensureStatic, which needs cacheComponents: true in spark.config.ts`,
        );
      }
    }
  }
  for (const file of files) {
    if (!/(?:^|\/)page\.[jt]sx?$/.test(file)) continue;
    // A parallel route's page shows inside another page, never on its own.
    if (file.split('/').some((part) => part.startsWith('@'))) continue;
    const module = await load(file);
    if (CACHE_COMPONENTS) {
      for (const removed of ['prerender', 'revalidate']) {
        if (module?.[removed] !== undefined) {
          throw new Error(
            `${file} exports ${removed}, which cacheComponents replaces: every page is prerendered, and what it caches says how long it lasts with 'use cache' and cacheLife()`,
          );
        }
      }
    } else if (module?.['prerender'] !== true) {
      continue;
    }
    // A page of a host's tree is rendered for each of the tree's hosts.
    const names: Array<string | undefined> = hosts[file.slice(0, file.indexOf('/'))] ?? [undefined];
    const add = (path: string): void => {
      for (const host of names) targets.push(host === undefined ? { path } : { path, host });
    };
    const pattern = pagePattern(file);
    if (!pattern.includes('[')) {
      add(pattern);
      continue;
    }
    const generate = module?.['generateStaticParams'];
    if (typeof generate !== 'function') {
      // Rendered per request, as parameters come.
      if (CACHE_COMPONENTS) continue;
      throw new Error(
        `${file} is prerendered, and its path has parameters: export generateStaticParams() to list them`,
      );
    }
    const listed: unknown = await (generate as () => unknown)();
    if (!Array.isArray(listed)) {
      throw new Error(`generateStaticParams() of ${file} must return a list of parameter objects`);
    }
    if (CACHE_COMPONENTS && listed.length === 0) {
      throw new Error(
        `generateStaticParams() of ${file} returned no parameters; with cacheComponents it must list at least one, so the page's shell can be checked when building`,
      );
    }
    for (const params of listed) {
      // `href` checks that every parameter is there.
      add(href(pattern as never, params as never));
    }
    // Values not listed get the route's shell, its parameters left holes;
    // it is rendered at a URL that is known to resolve to the route.
    if (CACHE_COMPONENTS) {
      const path = href(pattern as never, listed[0] as never);
      for (const host of names) {
        targets.push(
          host === undefined ? { path, route: pattern } : { path, host, route: pattern },
        );
      }
    }
  }
  return targets;
}

/** Why a request `spark build` makes to prerender a page cannot be answered. */
function unprerenderable(context: ServerContext, path: string): string | undefined {
  const middleware = [
    ...(context.middleware ?? []).map((index) => `global middleware #${String(index + 1)}`),
    ...scopedMiddleware(context.route ?? null),
  ];
  if (middleware.length === 0) return undefined;
  return `${path} is prerendered, but middleware applies to it (${middleware.join(', ')}). Prerendered pages are served without running JavaScript middleware: remove \`export const prerender\` or exclude the path from the middleware.`;
}

declare const __SPARK_CACHE_COMPONENTS__: boolean | undefined;

/**
 * Whether every page is prerendered as a static shell (`cacheComponents`).
 * Not defined where the bundle was not built by Spark's plugin.
 */
const CACHE_COMPONENTS =
  typeof __SPARK_CACHE_COMPONENTS__ !== 'undefined' && __SPARK_CACHE_COMPONENTS__;

/** Whether the page a plan leads to is kept as a static shell. */
function isShellPage(plan: Plan | null | undefined): boolean {
  return CACHE_COMPONENTS && plan !== null && plan !== undefined && plan.leaf !== 'route';
}

async function prerenderRequest(request: Request, context: ServerContext): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === PRERENDER_TARGETS) return Response.json(await prerenderTargets());
  const store = createRequestStore(request, context.dimensions, context.attributes);
  // A shell is resumed per request, through the page's middleware then: it
  // may sit behind middleware, which the build leaves out.
  if (isShellPage(context.route)) {
    store.shell = true;
    store.genericShell = request.headers.has(ROUTE_SHELL_HEADER);
  } else {
    const reason = unprerenderable(context, path);
    if (reason !== undefined) return new Response(reason, { status: 500 });
  }
  return prerendered(request, context, store);
}

export default function handler(request: Request, context: ServerContext = {}): Promise<Response> {
  if (context.prerender === true) return prerenderRequest(request, context);
  const store = createRequestStore(request, context.dimensions, context.attributes);
  return requestStorage.run(store, () =>
    failures.run([], async () => {
      try {
        const response = await runMiddleware(
          request,
          context,
          store,
          load,
          (routed, routedContext) => respond(routed, routedContext, store),
        );
        return withCookies(response, store);
      } catch (error) {
        // Route handlers and middleware: the server turns this into a 500,
        // and in development the overlay shows why.
        if (interruptOf(error) === undefined) reportServerError(error);
        throw error;
      }
    }),
  );
}

export { middlewareMatchers as middleware } from './middleware.js';

type ActionOutcome = {
  /** For actions called from the browser: what to report back. */
  result?: ActionResult;
  /** For form actions that ran without JavaScript. */
  formState?: unknown;
  /** A response that replaces rendering the page. */
  response?: Response;
};

const ACTION_HEADER = 'spark-action';

/** Run the server action a POST carries, before the page renders again. */
async function runAction(
  request: Request,
  store: RequestStore,
): Promise<ActionOutcome & { references?: ReturnType<typeof createTemporaryReferenceSet> }> {
  // The server has checked where the request comes from and how large its
  // body is (`actions` in spark.config.ts) before it gets here.
  const actionId = request.headers.get(ACTION_HEADER);
  store.phase = 'action';
  try {
    if (actionId !== null) {
      const references = createTemporaryReferenceSet();
      const type = request.headers.get('content-type') ?? '';
      const body = type.startsWith('multipart/form-data')
        ? await request.formData()
        : await request.text();
      const args = await decodeReply(body, { temporaryReferences: references });
      const action = (await loadServerAction(actionId)) as (...args: unknown[]) => unknown;
      try {
        return { result: { ok: true, value: await action(...args) }, references };
      } catch (error) {
        const interrupt = interruptOf(error);
        if (interrupt?.kind === 'redirect')
          return { result: { redirect: interrupt.location }, references };
        if (interrupt === undefined) reportServerError(error);
        const digest = (error as { digest?: unknown } | null)?.digest;
        const message =
          interrupt?.kind === 'http'
            ? (interrupt.message ??
              `The server action failed with status ${String(interrupt.status)}`)
            : 'The server action failed';
        return {
          result: { ok: false, message, digest: typeof digest === 'string' ? digest : undefined },
          references,
        };
      }
    }

    const formData = await request.formData();
    // A form action's result is the next state of `useActionState`, not nothing.
    const run = (await decodeAction(formData)) as (() => Promise<unknown>) | null;
    if (run === null) {
      return {
        response: new Response('Method Not Allowed\n', {
          status: 405,
          headers: { allow: 'GET, HEAD' },
        }),
      };
    }
    try {
      const value = await run();
      return { formState: await decodeFormState(value, formData) };
    } catch (error) {
      const interrupt = interruptOf(error);
      // After a form post the browser should load the target with GET.
      if (interrupt?.kind === 'redirect') {
        return {
          response: new Response(null, { status: 303, headers: { location: interrupt.location } }),
        };
      }
      throw error;
    }
  } finally {
    store.phase = 'render';
  }
}

async function respond(
  request: Request,
  context: ServerContext,
  store: RequestStore,
  /**
   * Set when the page's shell has gone out already: the page's payload is
   * handed here instead of answered.
   */
  deliver?: (payload: Payload) => void,
): Promise<Response> {
  const plan = context.route ?? null;
  const url = new URL(request.url);
  const target = context.rewrite === undefined ? url : new URL(context.rewrite, url);
  store.location = {
    pathname: url.pathname,
    search: url.search,
    params: Object.fromEntries(plan?.params ?? []),
    ...(store.shell ? { shell: store.genericShell ? ('route' as const) : ('page' as const) } : {}),
  };
  const wantsComponents = request.headers.get('accept')?.includes(COMPONENT_TYPE) === true;

  if (plan?.leaf === 'route') {
    const file = leafFile(plan.root);
    if (file === undefined) throw new Error('the resolved route handler has no file');
    store.phase = 'handler';
    // A handler has no browser URL to agree with, so it sees where the rewrite led.
    const handled = target === url ? request : new Request(target, request);
    return callRouteHandler(file, handled, Object.fromEntries(plan.params));
  }

  let outcome: Awaited<ReturnType<typeof runAction>> = {};
  if (request.method === 'POST') {
    outcome = await runAction(request, store);
    if (outcome.response !== undefined) return outcome.response;
    if (outcome.result !== undefined && 'redirect' in outcome.result) {
      // The browser follows the redirect itself; there is nothing to render here.
      return new Response(
        renderPayload(
          { root: { key: ':', outlets: {} }, action: outcome.result },
          outcome.references,
        ),
        {
          headers: { 'content-type': `${COMPONENT_TYPE};charset=utf-8` },
        },
      );
    }
  }

  // A prerendered page is rendered for every visitor at once.
  const leaf = plan === null ? undefined : leafFile(plan.root);
  const leafModule = leaf === undefined ? undefined : await load(leaf);
  // An intercepting route renders over a visitor's own page, never for everyone.
  if (leaf !== undefined && plan?.intercepted !== true && leafModule?.['prerender'] === true) {
    store.prerendering = leaf;
    const revalidate = leafModule['revalidate'];
    if (revalidate !== undefined && revalidate !== false) {
      if (typeof revalidate !== 'number' || !Number.isInteger(revalidate) || revalidate < 1) {
        throw new Error(`the revalidate of ${leaf} must be a whole number of seconds, or false`);
      }
      store.revalidate = revalidate;
    }
  }
  if (context.shell !== undefined) store.cacheSnapshot = new Map(context.shell.cache);
  store.routeShell = store.genericShell || context.shell?.route === true;
  // A prefetch of a page with holes is answered with its shell: what a
  // navigation can show at once, the same for everyone. The rest is
  // fetched when the navigation happens.
  if (
    wantsComponents &&
    request.headers.get(PREFETCH_HEADER) === '1' &&
    context.shell?.payload !== undefined
  ) {
    return new Response(bodyOf(context.shell.payload), {
      headers: {
        'content-type': `${COMPONENT_TYPE};charset=utf-8`,
        vary: COMPONENT_VARY,
        [SHELL_PAYLOAD_HEADER]: '1',
      },
    });
  }
  // A stored shell goes out before anything else is done for the request:
  // its metadata, its modules and its payload follow behind it. An empty
  // shell leaves nothing to send ahead, and the page answers as it would
  // without one, its status included.
  if (
    deliver === undefined &&
    context.shell !== undefined &&
    context.shell.html !== '' &&
    request.method === 'GET' &&
    !wantsComponents
  ) {
    let handOver!: (payload: Payload) => void;
    let handedOver = false;
    const payload = new Promise<Payload>((resolve) => {
      handOver = (rendered) => {
        handedOver = true;
        resolve(rendered);
      };
    });
    const rest = respond(request, context, store, handOver);
    return resumeStoredShell(context.shell, payload, rest, () => handedOver);
  }
  const rendering: Rendering = {
    searchParams: store.shell
      ? searchParamsHole(store)
      : store.prerendering === undefined
        ? Promise.resolve(searchParamsOf(target))
        : refusedSearchParams(store.prerendering),
    head: null,
    client: wantsComponents ? readRouterState(request) : undefined,
    // Pages the browser kept for other dimensions (another locale, say) are
    // no use to it: everything is rendered again, as for a refresh.
    refresh:
      wantsComponents &&
      (request.headers.get('spark-refresh') === '1' ||
        (request.headers.get(DIMENSIONS_HEADER) ?? '') !== dimensionsFingerprint(store.dimensions)),
    replacement: undefined,
    backgrounds: new Map(),
    dismissed: wantsComponents ? readDismissed(request, plan) : new Set(),
  };
  const slotsOpen = plan === null ? undefined : await openSlots(plan);
  if (slotsOpen !== undefined) rendering.backgrounds = slotsOpen.backgrounds;
  const root = plan?.root ?? rootOnly(context.tree ?? '');
  const found =
    plan !== null &&
    (wantsComponents ||
      rendersOnFullLoad(plan.root, (node) => rendering.backgrounds.has(segmentKey(node))));
  if (found) {
    try {
      const resolving = metadataLevels(
        plan.root,
        // A shell's head is static: metadata cannot wait for the request.
        store.shell ? refusedSearchParams(leaf ?? 'the page') : rendering.searchParams,
        true,
      ).then(resolveHead);
      // A shell's head is static: its metadata is refused the request.
      store.shellMetadata = store.shell;
      try {
        rendering.head = await resolving;
      } finally {
        store.shellMetadata = false;
      }
    } catch (error) {
      if (!(error instanceof MetadataFailure)) throw error;
      // A `generateMetadata` that throws fails its segment like a page would.
      const failure: Failure = {
        key: error.level.key,
        part: error.level.part,
        interrupt: interruptOf(error.reason),
        error: error.reason,
      };
      // Metadata that reads the parameters only means a route's shared
      // shell is not kept: nothing to report.
      if (failure.interrupt === undefined && !store.genericShell)
        reportServerError(failure.error, 'generateMetadata failed');
      if (!wantsComponents) {
        // Rendered all the same: a layout above may still interrupt (send a
        // visitor to sign in, say), and the outermost failure decides.
        failures.getStore()?.push(failure);
        rendering.head = await rootHead(plan.root);
      } else {
        if (failure.interrupt?.kind === 'redirect') return redirectResponse(failure.interrupt);
        const replacement = await replacementFor(plan.root, failure);
        const head = await rootHead(plan.root);
        const payload: Payload = {
          root: withHead(
            await buildSegment(plan.root, { ...rendering, replacement }, undefined),
            head,
          ),
        };
        return new Response(renderPayload(payload), {
          status: statusOf(failure),
          headers: {
            'content-type': `${COMPONENT_TYPE};charset=utf-8`,
            vary: COMPONENT_VARY,
          },
        });
      }
    }
  }
  const notFound: Failure = {
    key: segmentKey(root),
    part: 'page',
    interrupt: { kind: 'http', status: 404, message: undefined },
    error: undefined,
  };

  if (wantsComponents) {
    const intercepted = interceptedSlotId(plan);
    // Navigations stream right away; boundaries in the browser handle what
    // fails, and the client router follows redirects.
    const payload: Payload = found
      ? {
          root: withHead(
            await buildSegment(plan.root, rendering, rendering.client),
            rendering.head,
          ),
          action: outcome.result,
          ...(slotsOpen === undefined ? {} : { dismiss: slotsOpen.dismiss }),
          ...(intercepted === undefined ? {} : { intercepted }),
        }
      : {
          root: withHead(
            await buildSegment(
              root,
              { ...rendering, replacement: await replacementFor(root, notFound) },
              undefined,
            ),
            await rootHead(root),
          ),
        };
    return new Response(renderPayload(payload, outcome.references), {
      status: found ? 200 : 404,
      headers: {
        'content-type': `${COMPONENT_TYPE};charset=utf-8`,
        vary: COMPONENT_VARY,
      },
    });
  }

  if (!found) return recover(notFound, root, rendering);

  const recorded = failures.getStore() ?? [];
  const payload: Payload = {
    root: withHead(await buildSegment(plan.root, rendering, undefined), rendering.head),
    formState: outcome.formState,
    ...(slotsOpen === undefined ? {} : { dismiss: slotsOpen.dismiss }),
  };
  if (store.shell) {
    // Only middleware that leaves prerendered pages alone lets a page without
    // holes be served from files; otherwise it is resumed like any shell.
    const middleware = unprerenderable(context, new URL(request.url).pathname) !== undefined;
    return buildShell(payload, middleware, await shellRequirements(plan));
  }
  if (deliver !== undefined) {
    deliver(payload);
    return new Response(null);
  }
  // Development renders every page per request; what would stop its shell
  // from being built shows in the overlay now rather than at `spark build`.
  if (
    import.meta.env.DEV &&
    CACHE_COMPONENTS &&
    request.method === 'GET' &&
    store.prerendering === undefined
  ) {
    // Reports its own failures; the page's HTML waits for it at its end.
    store.shellCheck = checkShell(request, context, store);
  }
  let html: ReadableStream<Uint8Array> | undefined;
  let shellError: unknown;
  try {
    html = await renderHtml(payload);
  } catch (error) {
    shellError = error;
  }
  const early = outermost(recorded, plan.root);
  if (early !== undefined) {
    if (html !== undefined) await html.cancel();
    return recover(early, plan.root, rendering);
  }
  if (html === undefined) {
    // Failed while rendering client components to HTML, where an interrupt
    // (a client component calling redirect(), say) still decides the answer
    return recover(
      {
        key: segmentKey(plan.root),
        part: 'page',
        interrupt: interruptOf(shellError),
        error: shellError,
      },
      plan.root,
      rendering,
    );
  }
  return htmlResponse(markLateFailures(html, recorded, recorded.length), 200);
}

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

declare const __SPARK_PRERENDER_TIMEOUT__: number | undefined;

/**
 * How long a shell's cached functions may take before the build gives up on
 * them, in milliseconds: `prerenderTimeout` in spark.config.ts.
 */
const CACHED_WORK_TIMEOUT =
  (typeof __SPARK_PRERENDER_TIMEOUT__ === 'undefined' ? 50 : __SPARK_PRERENDER_TIMEOUT__) * 1000;

/** A cached function's id as the compiler wrote it, as its module and name. */
function cachedFunctionName(id: string): string {
  const [module = id, name = ''] = id.split('#');
  return `${name.replace(/^\$\$hoist_\d+_/, '').replace(/\$\$impl$/, '')} in ${module}`;
}

/**
 * Wait until the shell's cached functions have settled: what is still
 * pending after that is request-time work, a hole in the shell. A cached
 * function that never settles waits for the request itself, which it
 * cannot: the build fails, naming it.
 */
async function settled(store: RequestStore): Promise<void> {
  const deadline = performance.now() + CACHED_WORK_TIMEOUT;
  let quiet = 0;
  while (quiet < 2) {
    await macrotask();
    quiet = store.pendingCache.size === 0 ? quiet + 1 : 0;
    if (performance.now() > deadline) {
      const names = [...store.pendingCache.keys()].map(cachedFunctionName).join(', ');
      throw new Error(
        `a 'use cache' function took longer than prerenderTimeout (${String(CACHED_WORK_TIMEOUT / 1000)} s) while rendering the static shell of ${new URL(store.request.url).pathname} (${names}). Does it wait for request data, such as searchParams passed in? Read it outside and pass what you need as arguments.`,
      );
    }
  }
}

/** How static a page must stay, as `export const ensureStatic` says. */
type StaticLevel = 'shell' | 'navigation';

const STATIC_RANK = { shell: 1, navigation: 2 } as const;

/** An `ensureStatic` a page or layout exports, and its file. */
type StaticSetting = { level: StaticLevel | false; file: string };

/** What the segments a plan renders ask of the page's static shell. */
type ShellRequirements = {
  /** The file that lets the page wait for the request without a shell (`instant = false`). */
  mayWait: string | undefined;
  /** The strictest `ensureStatic` of the segments, and the file that sets it. */
  ensureStatic: { level: StaticLevel; file: string } | undefined;
};

function staticLevelOf(file: string, value: unknown): StaticLevel | false | undefined {
  if (value === undefined || value === 'auto') return undefined;
  if (value === false || value === 'shell' || value === 'navigation') return value;
  throw new Error(
    `${file} exports ensureStatic = ${JSON.stringify(value)}; it must be 'auto', 'shell', 'navigation' or false`,
  );
}

function rankOf(level: StaticLevel | false): number {
  return level === false ? 0 : STATIC_RANK[level];
}

function stricter(
  current: StaticSetting | undefined,
  candidate: StaticSetting | undefined,
): StaticSetting | undefined {
  if (current === undefined) return candidate;
  if (candidate === undefined) return current;
  return rankOf(candidate.level) > rankOf(current.level) ? candidate : current;
}

/** Refuse a segment's `ensureStatic` that undoes the one above it. */
function checkOverride(above: StaticSetting, below: StaticSetting): void {
  if ((above.level === false) !== (below.level === false)) {
    throw new Error(
      `${below.file} exports ensureStatic = ${JSON.stringify(below.level)}, but ${above.file} above it exports ${JSON.stringify(above.level)}: false and a static level cannot be mixed between a segment and the segments below it`,
    );
  }
  if (rankOf(below.level) < rankOf(above.level)) {
    throw new Error(
      `${below.file} exports ensureStatic = ${JSON.stringify(below.level)}, but ${above.file} above it requires ${JSON.stringify(above.level)}: a segment may only make it stricter`,
    );
  }
}

/**
 * What the pages and layouts the plan renders ask of its shell. A segment's
 * `ensureStatic` holds for the whole page: what is below it may only be
 * stricter, and parallel routes rendered together set the same value or
 * none.
 */
async function shellRequirements(plan: Plan): Promise<ShellRequirements> {
  let mayWait: string | undefined;
  let strictest: StaticSetting | undefined;
  /** The strictest setting the node and the segments below it export. */
  const visit = async (
    node: PlanNode,
    above: StaticSetting | undefined,
  ): Promise<StaticSetting | undefined> => {
    const settingOf = async (file: string | undefined): Promise<StaticSetting | undefined> => {
      if (file === undefined) return undefined;
      const module = await load(file);
      if (module?.['instant'] === false) mayWait ??= file;
      const level = staticLevelOf(file, module?.['ensureStatic']);
      return level === undefined ? undefined : { level, file };
    };
    const own = await settingOf(node.files.layout);
    if (own !== undefined && above !== undefined) checkOverride(above, own);
    const inherited = own ?? above;
    // A page is what its layout shows as `children`, beside the layout's
    // parallel routes: it is one of them, not above them.
    const outlets: Array<() => Promise<StaticSetting | undefined>> = [
      async () => {
        const page = await settingOf(node.files.page);
        if (page !== undefined && inherited !== undefined) checkOverride(inherited, page);
        return page;
      },
      ...[node.children, ...Object.values(node.slots)].map(
        (slot) => () =>
          slot?.kind === 'matched' ? visit(slot.node, inherited) : Promise.resolve(undefined),
      ),
    ];
    let set: StaticSetting | undefined;
    for (const outlet of outlets) {
      const below = await outlet();
      if (below === undefined) continue;
      if (set !== undefined && set.level !== below.level) {
        throw new Error(
          `${set.file} and ${below.file} are rendered together in parallel routes but export different ensureStatic values (${JSON.stringify(set.level)} and ${JSON.stringify(below.level)}): parallel routes rendered together must export the same value or none; export it once from the layout that holds them`,
        );
      }
      set = below;
    }
    const result = stricter(own, set);
    strictest = stricter(strictest, result);
    return result;
  };
  await visit(plan.root, undefined);
  const ensureStatic =
    strictest === undefined || strictest.level === false
      ? undefined
      : { level: strictest.level, file: strictest.file };
  if (mayWait !== undefined && ensureStatic !== undefined) {
    throw new Error(
      `${mayWait} exports instant = false, so the page may wait for the request without a shell, but ${ensureStatic.file} exports ensureStatic = '${ensureStatic.level}': remove one of them`,
    );
  }
  return { mayWait, ensureStatic };
}

/** What made a shell's holes, for messages about them. */
function holeCauses(store: RequestStore): string {
  if (store.holes.size === 0) {
    return 'something waits for the request that Spark cannot name, such as a client component calling useSearchParams(), or uncached work that is not a fetch';
  }
  return `it waits for ${[...store.holes].join(', ')}`;
}

/**
 * In development, render a page's static shell as the build would, in the
 * background, so what would fail or empty it shows in the overlay.
 */
async function checkShell(
  request: Request,
  context: ServerContext,
  page: RequestStore,
): Promise<void> {
  const store = createRequestStore(request, context.dimensions, context.attributes);
  store.shell = true;
  try {
    await requestStorage.run(store, () => failures.run([], () => respond(request, context, store)));
  } catch (error) {
    requestStorage.run(store, () => {
      reportServerError(error, 'the static shell cannot be built');
    });
  } finally {
    // The page's HTML carries them if it is not finished yet, before the
    // browser listens for errors reported later.
    page.errors.push(...store.errors);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const DOCUMENT_END = '</body></html>';

/**
 * Render the payload until the cached functions it calls have settled; what
 * still waits then is a hole.
 */
async function prerenderUntilSettled(
  payload: Payload,
  store: RequestStore,
): Promise<ReadableStream<Uint8Array>> {
  const controller = new AbortController();
  const rendering = unguarded(() =>
    prerenderPayload(located(payload), {
      signal: controller.signal,
      onError(error: unknown) {
        // Aborting reports each hole with the abort's reason.
        if (controller.signal.aborted) return undefined;
        if (interruptOf(error) === undefined) reportServerError(error);
        const digest = (error as { digest?: unknown } | null)?.digest;
        return typeof digest === 'string' ? digest : undefined;
      },
    }),
  );
  try {
    await settled(store);
  } finally {
    controller.abort();
  }
  return (await rendering).prelude;
}

/**
 * Render a page's static shell for the build: what reads the request is left
 * a hole. The answer carries the shell, React's postponed state and the
 * cached results it used, for `spark build` to keep (`StoredShell`).
 */
async function buildShell(
  payload: Payload,
  middleware: boolean,
  requirements: ShellRequirements,
): Promise<Response> {
  const store = requestStorage.getStore();
  if (store === undefined) throw new Error('a shell is built outside a request');
  // Kept as it is too, for navigations to show before the page arrives.
  const shellPayload = new Uint8Array(
    await new Response(await prerenderUntilSettled(payload, store)).arrayBuffer(),
  );
  const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
  const shell = await ssr.prerenderShell(new Response(shellPayload).body ?? new ReadableStream());
  if (store.shellProblems.length > 0) throw new Error(store.shellProblems.join('\n'));
  const path = new URL(store.request.url).pathname;
  const required = requirements.ensureStatic;
  // A route's shared shell has its parameters for holes and is kept only
  // when it shows something: the pages of the route's values are checked.
  if (required?.level === 'navigation' && shell.postponed !== null && !store.genericShell) {
    throw new Error(
      `${path} must be stored whole, as ${required.file} exports ensureStatic = 'navigation', but its shell has holes: ${holeCauses(store)}. Cache what the page shows with 'use cache', or lower ensureStatic to 'shell' to let parts of it be rendered per request inside <Suspense>.`,
    );
  }
  if (shell.prelude.length === 0 && requirements.mayWait === undefined && !store.genericShell) {
    const problem = `${path} has an empty static shell: something outside <Suspense> reads the request (cookies(), headers(), searchParams, connection()) or waits for uncached data, so the whole page waits for each request (${holeCauses(store)}). Wrap it in <Suspense> or cache it with 'use cache'`;
    if (required !== undefined) {
      throw new Error(
        `${problem}; ${required.file} exports ensureStatic = '${required.level}', which requires a shell.`,
      );
    }
    const message = `${problem}, or export const instant = false to say the page may wait.`;
    if (import.meta.env.DEV) reportServerError(new Error(message), 'static shell');
    // `spark build` lists lines with this prefix as warnings.
    else console.warn(`spark: warning: ${message}`);
  }
  // A route's shell is kept only if it shows something and its metadata does
  // not depend on the parameters; otherwise unlisted values render whole.
  if (store.genericShell) {
    const failed = (failures.getStore() ?? []).length > 0;
    if (shell.prelude.length === 0 || failed) return new Response(null, { status: 204 });
  } else if (shell.postponed === null && !middleware) {
    // A page without holes is kept whole, unless JavaScript middleware must
    // run for it on every request.
    return htmlResponse(await renderHtml(payload), 200);
  }
  let html = decoder.decode(shell.prelude);
  // The resumed rest ends the document.
  if (html.endsWith(DOCUMENT_END)) html = html.slice(0, -DOCUMENT_END.length);
  const stored: StoredShell = {
    html,
    postponed: shell.postponed,
    cache: [...store.cacheSnapshot],
    // A route's shell holds another URL's segments: it is not shown for this one.
    ...(store.genericShell ? { route: true } : { payload: encodeBody(shellPayload) }),
  };
  return Response.json(stored, { headers: { 'spark-prerender-shell': '1' } });
}

/**
 * Answer a full load of a page with holes: its stored shell at once, then
 * what the request renders into the holes.
 */
function resumeStoredShell(
  shell: StoredShell,
  payload: Promise<Payload>,
  /** The rest of the page's answer, settled once it has handed over its payload. */
  rest: Promise<Response>,
  handedOver: () => boolean,
): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  let released = false;
  const resume = async (): Promise<void> => {
    try {
      await writer.write(encoder.encode(shell.html));
      // What settles the rest after the payload is no longer the answer's.
      const unanswered = rest.then(
        () => {
          if (handedOver()) return new Promise<never>(() => undefined);
          throw new Error(
            'the page answered without rendering, after its shell had gone out; what changes its answer must be in a hole',
          );
        },
        (error: unknown) => {
          if (!handedOver()) throw error;
          reportServerError(error, 'the page failed after handing over its payload');
          return new Promise<never>(() => undefined);
        },
      );
      const handed = await Promise.race([payload, unanswered]);
      const ssr = await import.meta.viteRsc.loadModule<typeof SsrEntry>('ssr', 'index');
      const resumed =
        shell.postponed === null
          ? ssr.completeShell(renderPayload(handed))
          : await ssr.resumeShell(renderPayload(handed), shell.postponed);
      writer.releaseLock();
      released = true;
      // Closes or aborts the response with the resumed stream.
      await resumed.pipeTo(writable);
    } catch (error) {
      reportServerError(error, 'resuming the page failed');
      // The shell has gone out with its status; the browser sees the
      // response break off.
      if (!released) {
        try {
          await writer.abort(error);
        } catch (aborting) {
          console.error('closing the response after a failed resume failed:', aborting);
        }
      }
    }
  };
  // `resume` handles its own failures.
  void resume();
  return htmlResponse(readable, 200);
}

/**
 * The root level of a tree alone (`''` without configured hosts), for
 * rendering not-found when no plan exists.
 */
function rootOnly(tree: string): PlanNode {
  const root: PlanNode = {
    directory: tree,
    files: {},
    segment: '',
    params: [],
    leaf: null,
    children: null,
    slots: {},
  };
  const prefix = tree === '' ? '' : `${tree}/`;
  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const name = file.slice(prefix.length);
    if (name.includes('/')) continue;
    // The tree's own files are named after their conventions.
    const kind = name.slice(0, name.lastIndexOf('.')) as keyof PlanNode['files'];
    root.files[kind] = file;
  }
  return root;
}

/**
 * A complete page for `status`, from the `global-error.tsx` of `tree` (`''`
 * without configured hosts), written at build time for the server to send
 * when JavaScript itself cannot answer.
 */
export async function renderStaticError(status: number, tree = ''): Promise<string> {
  const root = rootOnly(tree);
  const GlobalError = await component(root.files['global-error']);
  const element =
    GlobalError === undefined ? (
      <DefaultErrorDocument status={status} message={undefined} />
    ) : (
      <GlobalError status={status} message={undefined} />
    );
  const html = await renderHtml({ root: { key: 'static-error', element, outlets: {} } });
  return new Response(html).text();
}
