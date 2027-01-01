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

// The rendered page travels as a tree of segments. Each segment's element is
// its layout (with template and loading boundary) wrapping `<Outlet>`s, and
// each outlet names what fills it. Keeping the tree, rather than one finished
// element, is what lets a navigation reuse layouts that did not change and
// keep parallel routes the new URL does not address.

import type { ReactNode } from 'react';

export type SegmentPayload = {
  /** Identifies the segment across navigations: its directory and value. */
  key: string;
  /**
   * The segment's React key when the page renders from or for the shell
   * every URL of its route shares: its directory alone, the same for every
   * parameter value, so the request's tree matches the shell's.
   */
  shellKey?: string;
  /**
   * What the segment contributes to the URL, for
   * `useSelectedLayoutSegments`: fixed text, a parameter's value, or
   * `(group)`. Empty for the root, slots and pages.
   */
  value?: string;
  /** Left out when the client already shows this segment and may reuse it. */
  element?: ReactNode;
  outlets: Record<string, OutletPayload>;
  /**
   * The page's `<head>` elements, on the root segment only. Rendered once
   * for the whole page rather than with each page segment: a parallel route
   * kept from an earlier page would otherwise keep that page's title.
   */
  head?: ReactNode;
};

export type OutletPayload =
  | { kind: 'segment'; segment: SegmentPayload }
  | { kind: 'default'; key: string; element: ReactNode }
  /** Nothing in this outlet answers the new URL: keep what it shows. */
  | { kind: 'keep' }
  | { kind: 'empty' };

/**
 * A parallel route: the key of the layout segment holding it and its name.
 * Layouts at different levels may each have a slot of the same name, such
 * as an application-wide `@modal` and a nested one.
 */
export function slotId(owner: string, name: string): string {
  return `${owner}>${name}`;
}

export function slotName(id: string): string {
  return id.slice(id.lastIndexOf('>') + 1);
}

/**
 * The innermost of the slots `ids` named `name`. Every list of open slots
 * names a layout's slots before those of the layouts nested in them.
 */
export function innermostSlot(ids: Iterable<string>, name: string): string | undefined {
  let found: string | undefined;
  for (const id of ids) if (slotName(id) === name) found = id;
  return found;
}

/** What a server action returned, or why it did not. */
export type ActionResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string; digest: string | undefined }
  | { redirect: string };

/** Where the page is, for the navigation hooks. */
export type PageLocation = {
  pathname: string;
  search: string;
  params: Record<string, string | number | string[]>;
  /**
   * Set while a static shell renders: `page` for one URL's, whose query is
   * not known; `route` for the shell of every URL of a route, whose path
   * and parameters are not known either.
   */
  shell?: 'page' | 'route';
};

export type Payload = {
  root: SegmentPayload;
  location?: PageLocation;
  /** Present when the request ran a server action called from the browser. */
  action?: ActionResult | undefined;
  /** The state of a form action that ran without JavaScript, for `useActionState`. */
  formState?: unknown;
  /** The fingerprint of the request dimensions the payload was rendered for. */
  dimensions?: string;
  /** The build of the browser code the server sends; absent in development. */
  build?: string;
  /**
   * Where dismissing each parallel route the URL fills leads when there is
   * no history to go back to: the page's `background`, or its layout's URL.
   * Keyed by `slotId`.
   */
  dismiss?: Record<string, string>;
  /**
   * The `slotId` of the parallel route an intercepting route answered in,
   * over the page the browser showed.
   */
  intercepted?: string;
};

declare const __SPARK_BASE_PATH__: string | undefined;

/**
 * The path the application is served under (`basePath`), `''` at the root.
 * Not defined where the code was not built by Spark's plugin, in unit tests.
 */
export const BASE_PATH = typeof __SPARK_BASE_PATH__ === 'undefined' ? '' : __SPARK_BASE_PATH__;

/**
 * The URL the browser uses for a path of the application: under the base
 * path when it has one. Anything but a path (`?page=2`, another site) is
 * left as it is.
 */
export function withBasePath(href: string, basePath: string = BASE_PATH): string {
  if (basePath === '' || !href.startsWith('/') || href.startsWith('//')) return href;
  // The application's root is the base path itself, without a trailing slash.
  if (href === '/' || href.startsWith('/?') || href.startsWith('/#')) {
    return `${basePath}${href.slice(1)}`;
  }
  return `${basePath}${href}`;
}

/** The header that names the build of the browser code a request comes from. */
export const BUILD_HEADER = 'spark-build';

/** The header that carries the dimensions fingerprint the browser's pages have. */
export const DIMENSIONS_HEADER = 'spark-dimensions';

/**
 * The path of the page the browser shows behind any intercepting route, which
 * decides whether one answers a navigation.
 */
export const FROM_HEADER = 'spark-from';

/** The `slotId` of the intercepting route open, which closes when the browser leaves it. */
export const INTERCEPTED_HEADER = 'spark-intercepted';

/**
 * A short, header-safe digest of a request's dimensions; empty without any.
 * The browser compares it to tell when the pages it keeps no longer apply.
 */
export function dimensionsFingerprint(dimensions: Readonly<Record<string, string>>): string {
  const entries = Object.entries(dimensions).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  if (entries.length === 0) return '';
  // 32-bit FNV-1a over the JSON: stable, synchronous, and enough to tell
  // a handful of combinations apart.
  let hash = 0x811c9dc5;
  for (const unit of new TextEncoder().encode(JSON.stringify(entries))) {
    hash = Math.imul(hash ^ unit, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The segment keys the client shows, sent with navigations. */
export type RouterState = { key: string; outlets: Record<string, RouterState> };

export function routerState(segment: SegmentPayload): RouterState {
  const outlets: Record<string, RouterState> = {};
  for (const [name, outlet] of Object.entries(segment.outlets)) {
    if (outlet.kind === 'segment') outlets[name] = routerState(outlet.segment);
  }
  return { key: segment.key, outlets };
}

/**
 * Apply a navigation's payload to the one on screen: reused segments take
 * their element from the previous tree, kept outlets their previous content.
 */
export function mergePayload(
  previous: SegmentPayload | undefined,
  next: SegmentPayload,
): SegmentPayload {
  const reusable = previous !== undefined && previous.key === next.key;
  const element = next.element ?? (reusable ? previous.element : undefined);
  const outlets: Record<string, OutletPayload> = {};
  for (const [name, outlet] of Object.entries(next.outlets)) {
    const before = reusable ? previous.outlets[name] : undefined;
    if (outlet.kind === 'keep') {
      outlets[name] = before ?? { kind: 'empty' };
    } else if (outlet.kind === 'segment') {
      const previousSegment = before?.kind === 'segment' ? before.segment : undefined;
      outlets[name] = { kind: 'segment', segment: mergePayload(previousSegment, outlet.segment) };
    } else {
      outlets[name] = outlet;
    }
  }
  const merged: SegmentPayload = { key: next.key, outlets };
  if (next.value !== undefined) merged.value = next.value;
  if (element !== undefined) merged.element = element;
  // Never reused: every payload brings the head of the page it renders.
  if (next.head !== undefined) merged.head = next.head;
  return merged;
}
