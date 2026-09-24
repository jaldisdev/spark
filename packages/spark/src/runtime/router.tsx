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

import { startTransition, useEffect, useState, type ReactNode } from 'react';

import { mergePayload, routerState, type RouterState, type SegmentPayload } from './payload.js';
import { SegmentRoot } from './segments.js';

// The tree on screen. Only ever set in the browser: during server rendering
// this module is shared by every request.
let current: SegmentPayload | undefined;
let show: ((root: SegmentPayload) => void) | undefined;

/** Called once in the browser with the payload the page was rendered from. */
export function initialize(root: SegmentPayload): void {
  current = root;
}

/** What the browser shows, for the server to render only what changes. */
export function currentRouterState(): RouterState | undefined {
  return current === undefined ? undefined : routerState(current);
}

/** Show a new payload from the server, reusing what it left out. */
export function applyPayload(root: SegmentPayload): void {
  const merged = mergePayload(current, root);
  current = merged;
  startTransition(() => {
    show?.(merged);
  });
}

/** The application's root: the current segment tree. */
export function App({ initial }: { initial: SegmentPayload }): ReactNode {
  const [root, setRoot] = useState(initial);
  useEffect(() => {
    show = setRoot;
    return () => {
      show = undefined;
    };
  }, []);
  return <SegmentRoot root={root} />;
}
