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

'use client';

import { createFromFetch } from '@vitejs/plugin-rsc/browser';
import { createContext, startTransition, useEffect, useState, type ReactNode } from 'react';

import {
  DIMENSIONS_HEADER,
  mergePayload,
  routerState,
  type PageLocation,
  type Payload,
  type RouterState,
  type SegmentPayload,
} from './payload.js';
import { handleRedirectsWith, SegmentRoot } from './segments.js';

const COMPONENT_TYPE = 'text/x-component';
const PREFETCH_LIFETIME = 30_000;

export type NavigateOptions = {
  /** Replace the current history entry instead of adding one. */
  replace?: boolean;
  /** Scroll to the top (or to the URL's fragment) afterwards. Default true. */
  scroll?: boolean;
};

type Location = { url: string; root: SegmentPayload; location: PageLocation | undefined };

/** Where the page is; provided by `App` for the navigation hooks. */
export const LocationContext = createContext<PageLocation | null>(null);

type Shown = { root: SegmentPayload; location: PageLocation | undefined };

// What the browser shows, and the trees of history entries already visited.
// Only ever set in the browser: during server rendering this module is
// shared by every request.
let current: SegmentPayload | undefined;
let currentPage: PageLocation | undefined;
let currentUrl = '';
let currentDimensions = '';
let entryCounter = 0;
const visited = new Map<number, Location>();
const prefetched = new Map<
  string,
  { state: string; dimensions: string; at: number; payload: Promise<Payload> }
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
  const entry = (entryCounter += 1);
  window.history.replaceState({ ...(window.history.state as object | null), spark: entry }, '');
  visited.set(entry, { url: currentUrl, root, location: currentPage });
  window.addEventListener('popstate', (event) => {
    void restore(event.state);
  });
  handleRedirectsWith((location) => {
    void navigate(location, { replace: true });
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
  startTransition(() => {
    show?.({ root, location });
  });
  for (const listener of listeners) listener();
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
  cached: { state: string; dimensions: string; at: number } | undefined,
  state: string,
): boolean {
  return (
    cached !== undefined &&
    cached.state === state &&
    cached.dimensions === currentDimensions &&
    Date.now() - cached.at < PREFETCH_LIFETIME
  );
}

/** Show a new payload from the server, reusing what it left out. */
export function applyPayload(payload: Payload): void {
  adoptDimensions(payload);
  display(mergePayload(current, payload.root), currentUrl, payload.location ?? currentPage);
  const entry = entryOf(window.history.state);
  if (entry !== undefined && current !== undefined) {
    visited.set(entry, { url: currentUrl, root: current, location: currentPage });
  }
}

function entryOf(state: unknown): number | undefined {
  const entry = (state as { spark?: unknown } | null)?.spark;
  return typeof entry === 'number' ? entry : undefined;
}

function encodedState(): string {
  const state = currentRouterState();
  return state === undefined ? '' : encodeURIComponent(JSON.stringify(state));
}

async function requestPayload(
  url: string,
  state: string,
  refresh = false,
): Promise<{ payload: Payload; url: string }> {
  const headers: Record<string, string> = { accept: COMPONENT_TYPE };
  if (state !== '') headers['spark-router-state'] = state;
  if (refresh) headers['spark-refresh'] = '1';
  if (currentDimensions !== '') headers[DIMENSIONS_HEADER] = currentDimensions;
  const response = await fetch(url, { headers, credentials: 'same-origin' });
  // React's result is a thenable whose `then` does not chain, so it is
  // awaited rather than chained.
  const payload = await createFromFetch<Payload>(Promise.resolve(response));
  // Redirects are followed by fetch; the address bar shows where they led.
  return { payload, url: response.url === '' ? url : response.url };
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
  const target = new URL(href, window.location.href);
  if (target.origin !== window.location.origin) {
    window.location.assign(target.href);
    return;
  }
  const state = encodedState();
  const cached = prefetched.get(target.href);
  prefetched.delete(target.href);
  let result: { payload: Payload; url: string };
  try {
    result =
      cached !== undefined && isFresh(cached, state)
        ? { payload: await cached.payload, url: target.href }
        : await requestPayload(target.href, state);
  } catch (error) {
    // Whatever went wrong, a normal page load shows it properly.
    console.error('client navigation failed, loading the page instead:', error);
    window.location.assign(target.href);
    return;
  }
  const entry =
    options.replace === true
      ? (entryOf(window.history.state) ?? (entryCounter += 1))
      : (entryCounter += 1);
  if (options.replace === true) window.history.replaceState({ spark: entry }, '', result.url);
  else window.history.pushState({ spark: entry }, '', result.url);
  adoptDimensions(result.payload);
  display(mergePayload(current, result.payload.root), result.url, result.payload.location);
  if (current !== undefined) {
    visited.set(entry, { url: result.url, root: current, location: currentPage });
  }
  if (options.scroll !== false) scrollAfter(result.url);
}

async function restore(state: unknown): Promise<void> {
  const entry = entryOf(state);
  const known = entry === undefined ? undefined : visited.get(entry);
  if (known !== undefined) {
    display(known.root, known.url, known.location);
    return;
  }
  // An entry from before this page was loaded: fetch it like a navigation.
  const url = window.location.href;
  try {
    const { payload } = await requestPayload(url, encodedState());
    adoptDimensions(payload);
    display(mergePayload(current, payload.root), url, payload.location);
  } catch {
    window.location.reload();
  }
}

/** Load `href`'s payload ahead of a likely navigation. */
export function prefetch(href: string): void {
  const target = new URL(href, window.location.href);
  if (target.origin !== window.location.origin || target.href === currentUrl) return;
  const state = encodedState();
  if (isFresh(prefetched.get(target.href), state)) return;
  const dimensions = currentDimensions;
  const payload = requestPayload(target.href, state).then((result) => result.payload);
  // A failed prefetch is simply not used; the navigation fetches again.
  payload.catch(() => prefetched.delete(target.href));
  prefetched.set(target.href, { state, dimensions, at: Date.now(), payload });
}

/** Render every server component of the current page again. */
export async function refresh(): Promise<void> {
  const { payload } = await requestPayload(currentUrl, encodedState(), true);
  adoptDimensions(payload);
  display(mergePayload(current, payload.root), currentUrl, payload.location ?? currentPage);
}

/** The application's root: the current segment tree. */
export function App({ initial }: { initial: Payload }): ReactNode {
  const [shown, setShown] = useState<Shown>({ root: initial.root, location: initial.location });
  useEffect(() => {
    show = setShown;
    return () => {
      show = undefined;
    };
  }, []);
  return (
    <LocationContext.Provider value={shown.location ?? null}>
      <SegmentRoot root={shown.root} />
    </LocationContext.Provider>
  );
}
