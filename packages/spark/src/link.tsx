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

// Links that navigate inside the application without reloading the page.
// A plain `<a>` keeps the browser's own behaviour, which suits links the
// router should not handle.

import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';

import type { SlotName } from './routes.js';
import {
  dismiss as dismissSlot,
  DismissContext,
  navigate,
  prefetch as prefetchPayload,
  resolveSlot,
} from './runtime/router.js';
import { withBasePath } from './runtime/payload.js';
import { useEnclosingSlots } from './runtime/segments.js';

export type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> &
  (
    | { href: string; dismiss?: undefined }
    | {
        /** Where to go without history to go back to; by default the page's background. */
        href?: string;
        /**
         * Close this parallel route (a modal, say) instead of navigating: back
         * to where it was opened from when the tab's history holds it.
         */
        dismiss: SlotName;
      }
  ) & {
    /** Replace the current history entry instead of adding one. */
    replace?: boolean;
    /** Scroll to the top (or the fragment) after navigating. Default true. */
    scroll?: boolean;
    /**
     * Load the target ahead of time: when the pointer rests on the link, when it
     * scrolls into view, or not at all (the default).
     */
    prefetch?: 'hover' | 'viewport' | false;
    /**
     * Prefetch the whole page, rendered for this visitor, rather than only the
     * shell of a page with holes.
     */
    prefetchFull?: boolean;
    children?: ReactNode;
    /** The rendered `<a>`, for libraries that manage focus or measure it. */
    ref?: Ref<HTMLAnchorElement>;
  };

/** Whether the browser should handle this click itself (new tab, download, …). */
function leaveToBrowser(event: MouseEvent<HTMLAnchorElement>): boolean {
  const anchor = event.currentTarget;
  return (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (anchor.target !== '' && anchor.target !== '_self') ||
    anchor.hasAttribute('download') ||
    new URL(anchor.href).origin !== window.location.origin
  );
}

export function Link({
  href: given,
  dismiss,
  replace,
  scroll,
  prefetch = false,
  prefetchFull = false,
  onClick,
  onMouseEnter,
  children,
  ref,
  ...rest
}: LinkProps): ReactNode {
  const anchor = useRef<HTMLAnchorElement>(null);
  // The link needs the element itself, and so may whoever renders it.
  const attach = useCallback(
    (element: HTMLAnchorElement | null) => {
      anchor.current = element;
      if (typeof ref === 'function') ref(element);
      else if (ref !== null && ref !== undefined) ref.current = element;
    },
    [ref],
  );
  const targets = useContext(DismissContext);
  const enclosing = useEnclosingSlots();
  const slot = dismiss === undefined ? undefined : enclosing[dismiss];
  const resolved = dismiss === undefined ? undefined : resolveSlot(dismiss, slot, targets);
  // Without JavaScript, or opened in a new tab, a dismissing link goes where
  // dismissing would without history.
  const href = given ?? (resolved === undefined ? undefined : targets[resolved]) ?? '/';

  useEffect(() => {
    const element = anchor.current;
    if (prefetch !== 'viewport' || element === null || typeof IntersectionObserver === 'undefined')
      return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        prefetchPayload(href, { full: prefetchFull });
        observer.disconnect();
      }
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [href, prefetch, prefetchFull]);

  return (
    <a
      {...rest}
      ref={attach}
      href={withBasePath(href)}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        if (prefetch === 'hover') prefetchPayload(href, { full: prefetchFull });
      }}
      onClick={(event) => {
        onClick?.(event);
        if (leaveToBrowser(event)) return;
        event.preventDefault();
        if (dismiss !== undefined) {
          dismissSlot(dismiss, { fallback: href, enclosing: slot }).catch((error: unknown) => {
            reportError(error);
          });
          return;
        }
        const options: { replace?: boolean; scroll?: boolean } = {};
        if (replace !== undefined) options.replace = replace;
        if (scroll !== undefined) options.scroll = scroll;
        void navigate(href, options);
      }}
    >
      {children}
    </a>
  );
}

// Also the default export, so modules written to import it that way work unchanged.
export default Link;
