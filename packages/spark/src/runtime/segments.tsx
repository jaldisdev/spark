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

import {
  Component,
  createContext,
  Fragment,
  useContext,
  useMemo,
  type ComponentType,
  type ReactNode,
} from 'react';

import { interruptOf } from '../interrupts.js';

import { slotId, withBasePath, type OutletPayload, type SegmentPayload } from './payload.js';

const SegmentContext = createContext<SegmentPayload | null>(null);

/** For each slot name, the `slotId` of the nearest parallel route of that name rendering this. */
const SlotContext = createContext<Readonly<Record<string, string>>>({});

/**
 * The parallel routes the caller is rendered in, so that dismissing a slot
 * by name closes the one it is in rather than another of the same name.
 */
export function useEnclosingSlots(): Readonly<Record<string, string>> {
  return useContext(SlotContext);
}

// How a redirect caught while rendering is followed: the router replaces this
// with a client navigation once it runs.
let followRedirect = (location: string): void => {
  window.location.assign(withBasePath(location));
};

export function handleRedirectsWith(handler: (location: string) => void): void {
  followRedirect = handler;
}

function Segment({ segment }: { segment: SegmentPayload }): ReactNode {
  return <SegmentContext.Provider value={segment}>{segment.element}</SegmentContext.Provider>;
}

/**
 * The values of the segments below the nearest layout along `outlet`, for
 * `useSelectedLayoutSegments`. The first step follows `outlet`; deeper ones
 * follow `children`.
 */
export function useSegmentsBelow(outlet: string): string[] {
  const values: string[] = [];
  let segment = useContext(SegmentContext);
  let name = outlet;
  for (;;) {
    const next: OutletPayload | undefined = segment?.outlets[name];
    if (next?.kind !== 'segment') return values;
    segment = next.segment;
    if (segment.value !== undefined && segment.value !== '') values.push(segment.value);
    name = 'children';
  }
}

/** Renders a whole segment tree, starting at the routes directory. */
// The page's head, placed by the root layout's `children` outlet so it is
// rendered exactly once whatever the outlets below keep.
const HeadContext = createContext<{ owner: SegmentPayload; head: ReactNode } | null>(null);

export function SegmentRoot({ root }: { root: SegmentPayload }): ReactNode {
  return (
    <HeadContext.Provider value={{ owner: root, head: root.head }}>
      <Segment segment={root} />
    </HeadContext.Provider>
  );
}

/**
 * Where a layout places `children` or a parallel route. Spark passes these to
 * layouts; applications do not render them directly.
 */
export function Outlet({ name }: { name: string }): ReactNode {
  const parent = useContext(SegmentContext);
  const page = useContext(HeadContext);
  const enclosing = useContext(SlotContext);
  const owner = parent?.key;
  const slots = useMemo(
    () =>
      name === 'children' || owner === undefined
        ? enclosing
        : { ...enclosing, [name]: slotId(owner, name) },
    [enclosing, name, owner],
  );
  const head = name === 'children' && page !== null && page.owner === parent ? page.head : null;
  return (
    <>
      {head}
      <SlotContext.Provider value={slots}>
        <OutletContent outlet={parent?.outlets[name]} />
      </SlotContext.Provider>
    </>
  );
}

function OutletContent({ outlet }: { outlet: OutletPayload | undefined }): ReactNode {
  switch (outlet?.kind) {
    case 'segment':
      // Keyed by segment, so moving to a different page or parameter value
      // starts that subtree afresh while unchanged ones keep their state.
      return (
        <Segment key={outlet.segment.shellKey ?? outlet.segment.key} segment={outlet.segment} />
      );
    case 'default':
      return <Fragment key={outlet.key}>{outlet.element}</Fragment>;
    default:
      return null;
  }
}

/** Props an `error.tsx` component receives. */
export type ErrorProps = {
  status: number;
  message: string | undefined;
  digest: string | undefined;
  /** Render the segment again, for errors that may pass. Client-side only. */
  reset?: () => void;
};

type BoundaryProps = {
  children: ReactNode;
  /** Rendered for the matching interrupts thrown below. */
  notFound?: ReactNode;
  forbidden?: ReactNode;
  unauthorized?: ReactNode;
  /** The level's `error.tsx`, a client component. */
  ErrorComponent?: ComponentType<ErrorProps>;
};

/** The key of what currently fills a segment's `children`. */
function childKey(segment: SegmentPayload | null): string | undefined {
  const outlet = segment?.outlets['children'];
  if (outlet?.kind === 'segment') return outlet.segment.key;
  if (outlet?.kind === 'default') return outlet.key;
  return undefined;
}

/** Hands an error this boundary cannot render on to the next one up, unchanged. */
function rethrow(error: unknown): never {
  throw error;
}

/**
 * Catches what is thrown below one level: interrupts render their boundary,
 * other errors the level's error component, anything else goes further up.
 */
type BoundaryState = {
  error: unknown;
  caughtAt: string | undefined;
  /** The segment shown when a redirect was caught. */
  caughtIn: SegmentPayload | null;
};

export class Boundary extends Component<BoundaryProps, BoundaryState> {
  static override contextType = SegmentContext;
  declare context: SegmentPayload | null;
  override state: BoundaryState = {
    error: undefined,
    caughtAt: undefined,
    caughtIn: null,
  };

  static getDerivedStateFromError(error: unknown): { error: unknown } {
    return { error };
  }

  override componentDidCatch(error: unknown): void {
    this.setState({ caughtAt: childKey(this.context), caughtIn: this.context });
    // Followed once, when caught: rendering happens again and again while the
    // boundary holds the error, and following it each time loops.
    const interrupt = interruptOf(error);
    if (interrupt?.kind === 'redirect') followRedirect(interrupt.location);
  }

  override componentDidUpdate(): void {
    const { error, caughtAt, caughtIn } = this.state;
    if (error === undefined) return;
    // Moving to another page below this level clears what was caught here.
    // A redirect is cleared by whatever page comes next, the one it led to:
    // that page may leave this level's own child as it was, as moving
    // between two pages of a group does for a boundary above the group.
    const redirected =
      interruptOf(error)?.kind === 'redirect' && caughtIn !== null && caughtIn !== this.context;
    if (redirected || (caughtAt !== undefined && caughtAt !== childKey(this.context))) {
      this.setState({ error: undefined, caughtAt: undefined, caughtIn: null });
    }
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    const interrupt = interruptOf(error);
    if (interrupt?.kind === 'redirect') return null;
    if (interrupt?.kind === 'http') {
      const element =
        interrupt.status === 404
          ? this.props.notFound
          : interrupt.status === 403
            ? this.props.forbidden
            : interrupt.status === 401
              ? this.props.unauthorized
              : undefined;
      if (element !== undefined) return element;
    }
    const { ErrorComponent } = this.props;
    if (ErrorComponent === undefined) rethrow(error);
    const digest =
      typeof error === 'object' && error !== null && 'digest' in error
        ? String(error.digest)
        : undefined;
    return (
      <ErrorComponent
        status={interrupt?.kind === 'http' ? interrupt.status : 500}
        message={interrupt?.kind === 'http' ? interrupt.message : undefined}
        digest={digest}
        reset={() => {
          this.setState({ error: undefined, caughtAt: undefined, caughtIn: null });
        }}
      />
    );
  }
}
