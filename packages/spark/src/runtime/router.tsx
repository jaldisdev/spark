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

'use client';

import { createFromFetch, createFromReadableStream } from '@vitejs/plugin-rsc/browser';
import { createContext, startTransition, useEffect, useState, type ReactNode } from 'react';

import {
  BUILD_HEADER,
  DIMENSIONS_HEADER,
  FROM_HEADER,
  INTERCEPTED_HEADER,
  innermostSlot,
  mergePayload,
  routerState,
  slotId,
  type PageLocation,
  type Payload,
  type RouterState,
  type SegmentPayload,
  withBasePath,
} from './payload.js';
import { interruptOf } from '../interrupts.js';
import { handleRedirectsWith, SegmentRoot } from './segments.js';

const COMPONENT_TYPE = 'text/x-component';
/** How long a prefetched page is used, unless the server says longer. */
const PREFETCH_LIFETIME = 30_000;
/** How long, in seconds, the server says a payload may be kept. */
const STALE_HEADER = 'spark-stale';
/** Marks a payload that is only a page's shell, its holes never arriving. */
const SHELL_HEADER = 'spark-shell';

/** Counts navigations, so a slow one gives way to the next. */
let navigations = 0;

export type PrefetchOptions = {
  /**
   * Load the whole page, what reads the request included, rendered for this
   * visitor. By default a page with holes loads only its shell.
   */
  full?: boolean;
};

export type NavigateOptions = {
  /** Replace the current history entry instead of adding one. */
  replace?: boolean;
  /** Scroll to the top (or to the URL's fragment) afterwards. Default true. */
  scroll?: boolean;
  /** Parallel routes to close, by `slotId`: they show their defaults instead of being kept. */
  dismiss?: string[];
};

type Location = {
  url: string;
  root: SegmentPayload;
  location: PageLocation | undefined;
  dismiss: Record<string, string>;
  interception: Interception;
};

/**
 * The page the browser shows behind any intercepting route (its URL is the
 * address bar's otherwise), and the `slotId` of the intercepting route open.
 */
type Interception = { origin: string; slot: string | undefined };

/** Where the page is; provided by `App` for the navigation hooks. */
export const LocationContext = createContext<PageLocation | null>(null);

/** Where dismissing each open parallel route (by `slotId`) leads without history, for `<Link dismiss>`. */
export const DismissContext = createContext<Record<string, string>>({});

type Shown = {
  root: SegmentPayload;
  location: PageLocation | undefined;
  dismiss: Record<string, string>;
};

/**
 * What the router keeps in each history entry: the entry's id, its position
 * in the tab's history, and for each open parallel route (by `slotId`) the
 * position of the entry it was opened from, where it was closed.
 */
type EntryState = { spark: string; position: number; bases: Record<string, number> };

const DISMISS_HEADER = 'spark-dismiss';

// What the browser shows, and the trees of history entries already visited.
// Only ever set in the browser: during server rendering this module is
// shared by every request.
let current: SegmentPayload | undefined;
let currentPage: PageLocation | undefined;
let currentUrl = '';
let currentDimensions = '';
// The build of the browser code running, which the server checks it still sends.
let currentBuild: string | undefined;
let entryCounter = 0;
// Entries of earlier documents in the same tab keep their ids in
// `history.state`, so ids carry this document's own prefix. `randomUUID` is
// missing outside secure contexts, such as a page served over plain HTTP on a
// LAN address; `getRandomValues` is not.
const documentId =
  typeof crypto === 'undefined'
    ? ''
    : Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
let position = 0;
let bases: Record<string, number> = {};
let dismissTargets: Record<string, string> = {};
let interception: Interception = { origin: '', slot: undefined };
const visited = new Map<string, Location>();
const prefetched = new Map<
  string,
  {
    state: string;
    dimensions: string;
    from: string;
    at: number;
    /** Whether the answer is only the page's shell, to show while the rest is fetched. */
    shell: boolean;
    /** Milliseconds it may be used for; until the answer arrives, the shortest. */
    lifetime: number;
    payload: Promise<Payload>;
  }
>();
let show: ((shown: Shown) => void) | undefined;
const listeners = new Set<() => void>();

/** Called once in the browser with the payload the page was rendered from. */
export function initialize(payload: Payload): void {
  const root = payload.root;
  current = root;
  currentPage = payload.location;
  currentUrl = window.location.href;
  currentDimensions = payload.dimensions ?? '';
  currentBuild = payload.build;
  // A reload keeps the entry's place in history and where its parallel
  // routes were opened from; a fresh load starts a history of its own.
  const kept = readEntryState(window.history.state);
  position = kept?.position ?? 0;
  const open = openSlots(root);
  bases = Object.fromEntries(Object.entries(kept?.bases ?? {}).filter(([slot]) => open.has(slot)));
  dismissTargets = payload.dismiss ?? {};
  interception = { origin: currentUrl, slot: undefined };
  const entry = newEntry();
  window.history.replaceState(
    { ...(window.history.state as object | null), spark: entry, position, bases },
    '',
  );
  remember(entry);
  window.addEventListener('popstate', (event) => {
    void restore(event.state);
  });
  // A boundary meets its redirect again on every render, and an action's
  // page and the code that called it often redirect to the same place:
  // each redirect is followed once while it is under way.
  let redirecting: string | undefined;
  const follow = (location: string): void => {
    if (redirecting === location) return;
    redirecting = location;
    void navigate(location, { replace: true }).finally(() => {
      if (redirecting === location) redirecting = undefined;
    });
  };
  handleRedirectsWith(follow);
  // A redirect thrown where no boundary catches it, in an effect or an event
  // handler, is followed like one thrown while rendering instead of left as
  // an uncaught error.
  const followEscaped = (event: Event, error: unknown): void => {
    const interrupt = interruptOf(error);
    if (interrupt?.kind !== 'redirect') return;
    event.preventDefault();
    follow(interrupt.location);
  };
  window.addEventListener('error', (event) => {
    followEscaped(event, event.error);
  });
  window.addEventListener('unhandledrejection', (event) => {
    followEscaped(event, event.reason);
  });
}

/** What the browser shows, for the server to render only what changes. */
export function currentRouterState(): RouterState | undefined {
  return current === undefined ? undefined : routerState(current);
}

/** The URL of what is on screen. Changes once a navigation has its payload. */
export function currentLocation(): string {
  return currentUrl;
}

/** Be told whenever the page shows a different URL. */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function display(root: SegmentPayload, url: string, location: PageLocation | undefined): void {
  current = root;
  currentPage = location;
  currentUrl = url;
  const dismiss = dismissTargets;
  startTransition(() => {
    show?.({ root, location, dismiss });
  });
  for (const listener of listeners) listener();
}

function newEntry(): string {
  entryCounter += 1;
  return `${documentId}-${String(entryCounter)}`;
}

function readEntryState(state: unknown): EntryState | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const { spark, position: at, bases: opened } = state as Record<string, unknown>;
  if (typeof spark !== 'string' || typeof at !== 'number') return undefined;
  const valid =
    typeof opened === 'object' && opened !== null
      ? Object.entries(opened).filter(
          (entry): entry is [string, number] => typeof entry[1] === 'number',
        )
      : [];
  return { spark, position: at, bases: Object.fromEntries(valid) };
}

/**
 * The parallel routes other than `children` that show a page in `root`, with
 * the route each shows: the key of the segment the slot holds.
 */
function openSlots(root: SegmentPayload): Map<string, string> {
  const open = new Map<string, string>();
  const visit = (segment: SegmentPayload): void => {
    const filled = Object.entries(segment.outlets).flatMap(([name, outlet]) =>
      outlet.kind === 'segment' ? [{ name, segment: outlet.segment }] : [],
    );
    // A layout's slots come before those nested below it, for `innermostSlot`.
    for (const { name, segment: held } of filled) {
      if (name === 'children') continue;
      // The slot's own segment is the same for all its routes; which one it
      // shows is the segment below it.
      const below = held.outlets['children'];
      open.set(slotId(segment.key, name), below?.kind === 'segment' ? below.segment.key : held.key);
    }
    for (const { segment: held } of filled) visit(held);
  };
  visit(root);
  return open;
}

/**
 * Where each parallel route open in `root` was opened from, for an entry
 * following the current one. A route the current entry already shows keeps
 * its origin (or has none, when the page was loaded with it open): moving
 * between its pages is steps inside it. A slot showing another route now
 * (or nothing before) opens it from the current entry, so an empty page
 * that keeps a slot closed at some URL does not count as an open modal.
 */
function basesFor(root: SegmentPayload, replace: boolean): Record<string, number> {
  const before = current === undefined ? new Map<string, string>() : openSlots(current);
  const next: Record<string, number> = {};
  for (const [slot, shown] of openSlots(root)) {
    const base = before.get(slot) === shown ? bases[slot] : replace ? undefined : position;
    if (base !== undefined) next[slot] = base;
  }
  return next;
}

/** Where dismissing each route open in `root` leads: the payload's word, or what was known. */
function targetsFor(root: SegmentPayload, payload: Payload): Record<string, string> {
  const targets: Record<string, string> = {};
  for (const slot of openSlots(root).keys()) {
    const target = payload.dismiss?.[slot] ?? dismissTargets[slot];
    if (target !== undefined) targets[slot] = target;
  }
  return targets;
}

/**
 * Note the dimensions a payload was rendered for. When they changed (another
 * locale, say), the pages kept for history and prefetching show the old ones
 * and are dropped.
 */
function adoptDimensions(payload: Payload): void {
  const dimensions = payload.dimensions ?? '';
  if (dimensions === currentDimensions) return;
  currentDimensions = dimensions;
  visited.clear();
  prefetched.clear();
}

function isFresh(
  cached:
    { state: string; dimensions: string; from: string; at: number; lifetime: number } | undefined,
  state: string,
): boolean {
  return (
    cached !== undefined &&
    cached.state === state &&
    cached.dimensions === currentDimensions &&
    cached.from === fromPath() &&
    Date.now() - cached.at < cached.lifetime
  );
}

/** How long a payload may be used: what the server says, never under the default. */
function lifetimeOf(response: Response): number {
  const seconds = Number(response.headers.get(STALE_HEADER) ?? '');
  return Number.isFinite(seconds) && seconds > 0
    ? Math.max(seconds * 1000, PREFETCH_LIFETIME)
    : PREFETCH_LIFETIME;
}

/** Show a new payload from the server, reusing what it left out. */
export function applyPayload(payload: Payload): void {
  adoptDimensions(payload);
  const root = mergePayload(current, payload.root);
  dismissTargets = targetsFor(root, payload);
  adoptInterception(payload, currentUrl);
  display(root, currentUrl, payload.location ?? currentPage);
  const entry = entryOf(window.history.state);
  if (entry !== undefined) remember(entry);
}

function remember(entry: string): void {
  if (current === undefined) return;
  visited.set(entry, {
    url: currentUrl,
    root: current,
    location: currentPage,
    dismiss: dismissTargets,
    interception,
  });
}

/**
 * Note whether an intercepting route answered `url`: then the page behind it
 * stays the one navigations start from; otherwise `url` is that page.
 */
function adoptInterception(payload: Payload, url: string): void {
  interception =
    payload.intercepted === undefined
      ? { origin: url, slot: undefined }
      : { origin: interception.origin, slot: payload.intercepted };
}

/** The path of the page behind any intercepting route, as the server matches it. */
function fromPath(): string {
  return interception.origin === '' ? '' : new URL(interception.origin).pathname;
}

/**
 * The headers that let the server answer a request with an intercepting
 * route, or close the one open, for requests rendering the current page.
 */
export function interceptionHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const from = fromPath();
  if (from !== '') headers[FROM_HEADER] = from;
  if (interception.slot !== undefined)
    headers[INTERCEPTED_HEADER] = encodeURIComponent(interception.slot);
  return headers;
}

function entryOf(state: unknown): string | undefined {
  return readEntryState(state)?.spark;
}

/**
 * The server sends another build's browser code now: this page's code cannot
 * show what it sends, so the page is loaded anew.
 */
export class OtherBuildError extends Error {
  override name = 'OtherBuildError';
}

/** The header naming this page's build, for requests the server checks it against. */
export function buildHeaders(): Record<string, string> {
  return currentBuild === undefined ? {} : { [BUILD_HEADER]: currentBuild };
}

/** Throw `OtherBuildError` when the server refused a request for coming from another build. */
export function checkBuild(response: Response): Response {
  if (response.status === 409 && response.headers.has(BUILD_HEADER)) {
    throw new OtherBuildError('the server has a newer build of the application');
  }
  return response;
}

function encodedState(): string {
  const state = currentRouterState();
  return state === undefined ? '' : encodeURIComponent(JSON.stringify(state));
}

async function requestPayload(
  url: string,
  state: string,
  refresh = false,
  dismissed: readonly string[] = [],
  prefetching: false | 'shell' | 'full' = false,
): Promise<{ payload: Payload; url: string; lifetime: number; shell: boolean }> {
  const headers: Record<string, string> = { accept: COMPONENT_TYPE };
  // A page with holes answers `1` with its shell; the development server's
  // request log leaves prefetches out.
  if (prefetching !== false) headers['spark-prefetch'] = prefetching === 'full' ? 'full' : '1';
  // Without the browser's state, nothing is kept to show behind an
  // intercepting route: the server answers the URL on its own.
  if (state !== '') Object.assign(headers, { 'spark-router-state': state }, interceptionHeaders());
  if (refresh) headers['spark-refresh'] = '1';
  if (dismissed.length > 0)
    headers[DISMISS_HEADER] = dismissed.map((slot) => encodeURIComponent(slot)).join(',');
  if (currentDimensions !== '') headers[DIMENSIONS_HEADER] = currentDimensions;
  Object.assign(headers, buildHeaders());
  const response = checkBuild(await fetch(url, { headers, credentials: 'same-origin' }));
  const shell = response.headers.get(SHELL_HEADER) === '1';
  // React's result is a thenable whose `then` does not chain, so it is
  // awaited rather than chained.
  const payload = shell
    ? await createFromReadableStream<Payload>(heldOpen(await response.arrayBuffer()))
    : await createFromFetch<Payload>(Promise.resolve(response));
  // Redirects are followed by fetch; the address bar shows where they led.
  return {
    payload,
    url: response.url === '' ? url : response.url,
    lifetime: lifetimeOf(response),
    shell,
  };
}

/**
 * A shell's payload as a stream that never ends: its holes never arrive,
 * and an end would fail what waits for them instead of leaving their
 * fallbacks shown.
 */
function heldOpen(bytes: ArrayBuffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(bytes));
    },
  });
}

function scrollAfter(url: string): void {
  requestAnimationFrame(() => {
    const fragment = new URL(url).hash.slice(1);
    const target = fragment === '' ? null : document.getElementById(decodeURIComponent(fragment));
    if (target === null) window.scrollTo(0, 0);
    else target.scrollIntoView();
  });
}

/** Go to `href` without reloading the page; other origins load normally. */
export async function navigate(href: string, options: NavigateOptions = {}): Promise<void> {
  const target = new URL(withBasePath(href), window.location.href);
  if (target.origin !== window.location.origin) {
    window.location.assign(target.href);
    return;
  }
  const state = encodedState();
  const dismissed = options.dismiss ?? [];
  navigations += 1;
  const navigation = navigations;
  // A prefetch did not ask for routes to be closed.
  const cached = dismissed.length === 0 ? prefetched.get(target.href) : undefined;
  prefetched.delete(target.href);
  let result: { payload: Payload; url: string };
  try {
    if (cached !== undefined && isFresh(cached, state)) {
      const payload = await cached.payload;
      if (cached.shell) {
        await navigateThroughShell(target, options, state, payload, navigation);
        return;
      }
      result = { payload, url: target.href };
    } else {
      result = await requestPayload(target.href, state, false, dismissed);
    }
  } catch (error) {
    // Whatever went wrong, a normal page load shows it properly.
    if (!(error instanceof OtherBuildError)) {
      console.error('client navigation failed, loading the page instead:', error);
    }
    window.location.assign(target.href);
    return;
  }
  const replace = options.replace === true;
  const entry = replace ? (entryOf(window.history.state) ?? newEntry()) : newEntry();
  adoptDimensions(result.payload);
  const root = mergePayload(current, result.payload.root);
  const nextBases = basesFor(root, replace);
  if (!replace) position += 1;
  bases = nextBases;
  dismissTargets = targetsFor(root, result.payload);
  adoptInterception(result.payload, result.url);
  const entryState: EntryState = { spark: entry, position, bases };
  if (replace) window.history.replaceState(entryState, '', result.url);
  else window.history.pushState(entryState, '', result.url);
  display(root, result.url, result.payload.location);
  remember(entry);
  if (options.scroll !== false) scrollAfter(result.url);
}

/**
 * Show a prefetched shell at once, its holes as their fallbacks, then the
 * page when it arrives. The page is requested for what the browser showed
 * before, not for the shell, which holds nothing to reuse.
 */
async function navigateThroughShell(
  target: URL,
  options: NavigateOptions,
  state: string,
  shell: Payload,
  navigation: number,
): Promise<void> {
  const before = current;
  const replace = options.replace === true;
  const entry = replace ? (entryOf(window.history.state) ?? newEntry()) : newEntry();
  const nextBases = basesFor(shell.root, replace);
  if (!replace) position += 1;
  bases = nextBases;
  const entryState: EntryState = { spark: entry, position, bases };
  if (replace) window.history.replaceState(entryState, '', target.href);
  else window.history.pushState(entryState, '', target.href);
  display(shell.root, target.href, shell.location);
  if (options.scroll !== false) scrollAfter(target.href);

  const result = await requestPayload(target.href, state);
  // Another navigation started meanwhile: the page is no longer wanted.
  if (navigation !== navigations) return;
  adoptDimensions(result.payload);
  const root = mergePayload(before, result.payload.root);
  dismissTargets = targetsFor(root, result.payload);
  adoptInterception(result.payload, result.url);
  if (result.url !== target.href) window.history.replaceState(entryState, '', result.url);
  display(root, result.url, result.payload.location);
  remember(entry);
}

async function restore(state: unknown): Promise<void> {
  const kept = readEntryState(state);
  position = kept?.position ?? 0;
  bases = kept?.bases ?? {};
  const known = kept === undefined ? undefined : visited.get(kept.spark);
  if (known !== undefined) {
    dismissTargets = known.dismiss;
    interception = known.interception;
    display(known.root, known.url, known.location);
    return;
  }
  // An entry from before this page was loaded. What the page shows now says
  // nothing about what it showed then (a modal open now was closed there),
  // so the server renders the entry as it would on its own.
  const url = window.location.href;
  try {
    const { payload } = await requestPayload(url, '');
    adoptDimensions(payload);
    const root = mergePayload(current, payload.root);
    dismissTargets = targetsFor(root, payload);
    adoptInterception(payload, url);
    display(root, url, payload.location);
  } catch (error) {
    if (!(error instanceof OtherBuildError)) {
      console.error('restoring a history entry failed, loading the page instead:', error);
    }
    window.location.reload();
  }
}

/**
 * The open parallel route named `name` a caller means: the one it is
 * rendered in (`enclosing`, from `useEnclosingSlots`), or else the innermost
 * open one of that name.
 */
export function resolveSlot(
  name: string,
  enclosing: string | undefined,
  targets: Readonly<Record<string, string>> = dismissTargets,
): string | undefined {
  if (enclosing !== undefined) return enclosing;
  // Before the browser has a page, during server rendering, the targets the
  // payload carries name the open routes.
  return current === undefined
    ? innermostSlot(Object.keys(targets), name)
    : innermostSlot(openSlots(current).keys(), name);
}

/**
 * Close the parallel route `name`, such as a modal. When this tab's history
 * holds the entry it was opened from, go back there, past any steps taken
 * inside it. Otherwise (the page was opened with it, in a new tab or from a
 * link) replace the entry with `fallback`, or the page's background, or the
 * URL of the layout that holds the route.
 *
 * `enclosing` is the `slotId` of the route named `name` the caller is
 * rendered in, for when layouts at several levels have a slot of that name.
 */
export async function dismiss(
  name: string,
  options: { fallback?: string | undefined; enclosing?: string | undefined } = {},
): Promise<void> {
  const slot = resolveSlot(name, options.enclosing);
  const base = slot === undefined ? undefined : bases[slot];
  if (base !== undefined && base < position) {
    window.history.go(base - position);
    return;
  }
  const target = options.fallback ?? (slot === undefined ? undefined : dismissTargets[slot]);
  if (target === undefined) {
    throw new Error(
      `dismiss('${name}'): no such parallel route is open, and no fallback was given`,
    );
  }
  await navigate(target, { replace: true, dismiss: slot === undefined ? [] : [slot] });
}

/** Load `href`'s payload ahead of a likely navigation. */
export function prefetch(href: string, options: PrefetchOptions = {}): void {
  const target = new URL(withBasePath(href), window.location.href);
  if (target.origin !== window.location.origin || target.href === currentUrl) return;
  const state = encodedState();
  const known = prefetched.get(target.href);
  // A shell does not do for a page wanted whole.
  if (isFresh(known, state) && !(options.full === true && known?.shell !== false)) return;
  const dimensions = currentDimensions;
  const entry = {
    state,
    dimensions,
    from: fromPath(),
    at: Date.now(),
    lifetime: PREFETCH_LIFETIME,
    shell: false,
    payload: requestPayload(
      target.href,
      state,
      false,
      [],
      options.full === true ? 'full' : 'shell',
    ).then((result) => {
      entry.lifetime = result.lifetime;
      entry.shell = result.shell;
      return result.payload;
    }),
  };
  // A failed prefetch is simply not used; the navigation fetches again.
  entry.payload.catch(() => prefetched.delete(target.href));
  prefetched.set(target.href, entry);
}

/** Render every server component of the current page again. */
export async function refresh(): Promise<void> {
  let payload: Payload;
  try {
    ({ payload } = await requestPayload(currentUrl, encodedState(), true));
  } catch (error) {
    if (!(error instanceof OtherBuildError)) throw error;
    window.location.reload();
    return;
  }
  adoptDimensions(payload);
  const root = mergePayload(current, payload.root);
  dismissTargets = targetsFor(root, payload);
  adoptInterception(payload, currentUrl);
  display(root, currentUrl, payload.location ?? currentPage);
}

/** The application's root: the current segment tree. */
export function App({ initial }: { initial: Payload }): ReactNode {
  const [shown, setShown] = useState<Shown>({
    root: initial.root,
    location: initial.location,
    dismiss: initial.dismiss ?? {},
  });
  useEffect(() => {
    show = setShown;
    return () => {
      show = undefined;
    };
  }, []);
  return (
    <LocationContext.Provider value={shown.location ?? null}>
      <DismissContext.Provider value={shown.dismiss}>
        <SegmentRoot root={shown.root} />
      </DismissContext.Provider>
    </LocationContext.Provider>
  );
}
