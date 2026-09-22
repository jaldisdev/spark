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

import { createContext, Fragment, useContext, type ReactNode } from 'react';

import type { SegmentPayload } from './payload.js';

const SegmentContext = createContext<SegmentPayload | null>(null);

function Segment({ segment }: { segment: SegmentPayload }): ReactNode {
  return <SegmentContext.Provider value={segment}>{segment.element}</SegmentContext.Provider>;
}

/** Renders a whole segment tree, starting at the routes directory. */
export function SegmentRoot({ root }: { root: SegmentPayload }): ReactNode {
  return <Segment segment={root} />;
}

/**
 * Where a layout places `children` or a parallel route. Spark passes these to
 * layouts; applications do not render them directly.
 */
export function Outlet({ name }: { name: string }): ReactNode {
  const parent = useContext(SegmentContext);
  const outlet = parent?.outlets[name];
  switch (outlet?.kind) {
    case 'segment':
      // Keyed by segment, so moving to a different page or parameter value
      // starts that subtree afresh while unchanged ones keep their state.
      return <Segment key={outlet.segment.key} segment={outlet.segment} />;
    case 'default':
      return <Fragment key={outlet.key}>{outlet.element}</Fragment>;
    default:
      return null;
  }
}
