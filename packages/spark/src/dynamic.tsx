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

// Code-split client components, optionally rendered only in the browser.

import {
  lazy,
  Suspense,
  useEffect,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';

export type DynamicOptions = {
  /** Render on the server too (the default), or only after mounting in the browser. */
  ssr?: boolean;
  /** Shown while the component loads, and on the server when `ssr` is false. */
  loading?: () => ReactNode;
};

type Loaded<Props> = ComponentType<Props> | { default: ComponentType<Props> };

/**
 * A component loaded on first render instead of with the page. Call it at
 * module level in a client component's module.
 */
export function dynamic<Props extends object>(
  load: () => Promise<Loaded<Props>>,
  options: DynamicOptions = {},
): ComponentType<Props> {
  const Lazy = lazy(async () => {
    const loaded = await load();
    return { default: 'default' in loaded ? loaded.default : loaded };
  });
  const placeholder = options.loading?.() ?? null;

  function Dynamic(props: Props): ReactNode {
    const [mounted, setMounted] = useState(options.ssr !== false);
    useEffect(() => {
      setMounted(true);
    }, []);
    if (!mounted) return placeholder;
    return (
      <Suspense fallback={placeholder}>
        <Lazy {...(props as Props & JSX.IntrinsicAttributes)} />
      </Suspense>
    );
  }
  return Dynamic;
}

// Also the default export, so modules written to import it that way work unchanged.
export default dynamic;
