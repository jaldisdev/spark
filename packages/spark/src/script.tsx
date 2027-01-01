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

// Third-party scripts, loaded when they are needed rather than all at once.

import { useEffect, type ReactNode, type ScriptHTMLAttributes } from 'react';

export type ScriptProps = Omit<
  ScriptHTMLAttributes<HTMLScriptElement>,
  'onLoad' | 'onError' | 'children'
> & {
  /**
   * `beforeInteractive`: part of the HTML, runs before the page is interactive.
   * `afterInteractive` (default): loaded once the page has hydrated.
   * `lazyOnload`: loaded when the browser is idle after the page loaded.
   */
  strategy?: 'beforeInteractive' | 'afterInteractive' | 'lazyOnload';
  onLoad?: () => void;
  onError?: () => void;
  /** An inline script, instead of `src`. */
  children?: string;
};

const OWN_PROPS = new Set(['strategy', 'onLoad', 'onError', 'children', 'src']);

/** The props that are attributes of the `<script>` element itself. */
function attributesOf(props: ScriptProps): Record<string, unknown> {
  return Object.fromEntries(Object.entries(props).filter(([name]) => !OWN_PROPS.has(name)));
}

/** Scripts already added, by `src` or `id`, so each loads once per page. */
const added = new Map<string, Promise<void>>();

function inject(props: ScriptProps): Promise<void> {
  const { src, children } = props;
  const attributes = attributesOf(props);
  const key = src ?? props.id ?? children ?? '';
  const existing = added.get(key);
  if (existing !== undefined) return existing;
  const loaded = new Promise<void>((resolve, reject) => {
    const element = document.createElement('script');
    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value === 'string' || typeof value === 'boolean')
        element.setAttribute(name, String(value));
    }
    if (src === undefined) {
      element.textContent = children ?? '';
      document.body.appendChild(element);
      resolve();
      return;
    }
    element.src = src;
    element.addEventListener('load', () => {
      resolve();
    });
    element.addEventListener('error', () => {
      added.delete(key);
      reject(new Error(`the script ${src} failed to load`));
    });
    document.body.appendChild(element);
  });
  added.set(key, loaded);
  return loaded;
}

function whenIdle(run: () => void): void {
  const later = (): void => {
    if ('requestIdleCallback' in window) window.requestIdleCallback(run);
    else setTimeout(run, 1);
  };
  if (document.readyState === 'complete') later();
  else window.addEventListener('load', later, { once: true });
}

export function Script(props: ScriptProps): ReactNode {
  const { strategy = 'afterInteractive', onLoad, onError } = props;

  useEffect(() => {
    if (strategy === 'beforeInteractive') return;
    const load = (): void => {
      inject(props).then(
        () => onLoad?.(),
        () => onError?.(),
      );
    };
    if (strategy === 'lazyOnload') whenIdle(load);
    else load();
    // Keyed by the script itself, not by callbacks that change every render:
    // a script loads once.
  }, [props.src, props.id, strategy]);

  if (strategy !== 'beforeInteractive') return null;
  const attributes = { ...attributesOf(props), src: props.src };
  return props.children === undefined ? (
    <script {...attributes} />
  ) : (
    <script {...attributes} dangerouslySetInnerHTML={{ __html: props.children }} />
  );
}

// Also the default export, so modules written to import it that way work unchanged.
export default Script;
