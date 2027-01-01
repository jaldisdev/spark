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

// The navigation hooks. They answer the same during server rendering and in
// the browser, from the location every payload carries.

import { use, useContext, useMemo } from 'react';

import type { ParamValue, RouteParams, RoutePattern, SlotName } from '../routes.js';
import type { PageLocation } from './payload.js';
import {
  dismiss,
  LocationContext,
  navigate,
  prefetch,
  refresh,
  type NavigateOptions,
  type PrefetchOptions,
} from './router.js';
import { useEnclosingSlots, useSegmentsBelow } from './segments.js';

export type Router = {
  push(href: string, options?: Pick<NavigateOptions, 'scroll'>): void;
  replace(href: string, options?: Pick<NavigateOptions, 'scroll'>): void;
  /** Render the current page's server components again, keeping client state. */
  refresh(): void;
  back(): void;
  forward(): void;
  /** Load `href` ahead of time: by default only the shell of a page with holes. */
  prefetch(href: string, options?: PrefetchOptions): void;
  /**
   * Close the parallel route `slot` (a modal, say): back to where it was
   * opened from, or, without that history, to `fallback`, the page's
   * `background` or its layout's URL. Where layouts at several levels have a
   * slot of that name, the one the caller is rendered in, else the innermost.
   */
  dismiss(slot: SlotName, options?: { fallback?: string }): void;
};

const router: Omit<Router, 'dismiss'> = {
  push(href, options = {}) {
    void navigate(href, options);
  },
  replace(href, options = {}) {
    void navigate(href, { ...options, replace: true });
  },
  refresh() {
    void refresh();
  },
  back() {
    window.history.back();
  },
  forward() {
    window.history.forward();
  },
  prefetch(href, options = {}) {
    prefetch(href, options);
  },
};

function useLocation(hook: string): PageLocation {
  const location = useContext(LocationContext);
  if (location === null) throw new Error(`${hook} can only be used inside a Spark page`);
  return location;
}

// What a static shell cannot know never comes while it renders: the
// component reading it waits, which leaves it a hole each request fills.
const NEVER = new Promise<never>(() => undefined);

/** Wait forever in a shell that does not know the URL's `part`. */
function useKnown(location: PageLocation, part: 'query' | 'path'): void {
  if (location.shell === 'route' || (part === 'query' && location.shell === 'page')) use(NEVER);
}

export function useRouter(): Router {
  const enclosing = useEnclosingSlots();
  return useMemo(
    () => ({
      ...router,
      dismiss(slot: SlotName, options: { fallback?: string } = {}) {
        dismiss(slot, { ...options, enclosing: enclosing[slot] }).catch((error: unknown) => {
          reportError(error);
        });
      },
    }),
    [enclosing],
  );
}

/** The path of the page on screen, without query or fragment. */
export function usePathname(): string {
  const location = useLocation('usePathname()');
  useKnown(location, 'path');
  return location.pathname;
}

/** The query of the page on screen. Read-only: navigate to change it. */
export function useSearchParams(): URLSearchParams {
  const location = useLocation('useSearchParams()');
  useKnown(location, 'query');
  const { search } = location;
  return useMemo(() => new URLSearchParams(search), [search]);
}

/**
 * The route parameters of the page on screen. Name the route to type them:
 * `useParams<'/blog/[id:int]'>()` gives `{ id: number }`. A component shown
 * under several routes describes the parameters it reads instead, such as
 * `useParams<{ id?: string }>()`; those are not checked against the routes.
 */
export function useParams<
  Route extends RoutePattern | Record<string, ParamValue | undefined> = RoutePattern,
>(): Route extends string ? RouteParams<Route> : Route {
  const location = useLocation('useParams()');
  useKnown(location, 'path');
  // The location holds the parameters of whichever route matched; the type
  // argument is the caller's word for which that is.
  return location.params as Route extends string ? RouteParams<Route> : Route;
}

/**
 * The segments below the layout this is called in: fixed text, parameter
 * values and `(group)` names. `parallelRoutesKey` picks a slot instead of
 * `children`.
 */
export function useSelectedLayoutSegments(parallelRoutesKey = 'children'): string[] {
  useKnown(useLocation('useSelectedLayoutSegments()'), 'path');
  return useSegmentsBelow(parallelRoutesKey);
}

/** The first segment below the layout this is called in, or `null`. */
export function useSelectedLayoutSegment(parallelRoutesKey = 'children'): string | null {
  useKnown(useLocation('useSelectedLayoutSegment()'), 'path');
  return useSegmentsBelow(parallelRoutesKey)[0] ?? null;
}
