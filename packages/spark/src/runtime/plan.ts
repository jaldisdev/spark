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

// The resolved route the server hands to the entry: the same shapes the
// Rust resolver serializes.

export type FileKind =
  | 'page'
  | 'layout'
  | 'template'
  | 'default'
  | 'loading'
  | 'error'
  | 'global-error'
  | 'not-found'
  | 'forbidden'
  | 'unauthorized'
  | 'route'
  | 'middleware';

export type PlanSlot =
  { kind: 'matched'; node: PlanNode } | { kind: 'unmatched'; default: string | null };

export type ParamValue = string | number | string[];

export type PlanNode = {
  directory: string;
  files: Partial<Record<FileKind, string>>;
  segment: string;
  params: Array<[string, ParamValue]>;
  leaf: 'page' | 'route' | null;
  children: PlanSlot | null;
  slots: Record<string, PlanSlot>;
};

export type Plan = {
  /** The configured host whose tree answered; `null` for the tree answering every other host. */
  host: string | null;
  leaf: 'page' | 'route';
  params: Array<[string, ParamValue]>;
  root: PlanNode;
};

export type ServerContext = {
  route?: Plan | null;
  /**
   * Without a route, the directory of the tree the request's host is
   * answered by, whose root renders the not-found page; `null` when no tree
   * answers the host.
   */
  tree?: string | null;
  /**
   * The path and query a configured rewrite led to. The request keeps the URL
   * the browser shows; the route and its search parameters come from here.
   */
  rewrite?: string;
  /** The global middleware this request goes through, by position in the stack. */
  middleware?: number[];
  /** The request dimensions Rust middleware set, by name. */
  dimensions?: Record<string, string>;
  /** The request attributes Rust middleware set, by name. */
  attributes?: Record<string, unknown>;
  /** Set while `spark build` prerenders pages: requests carry nothing of a visitor. */
  prerender?: boolean;
};

/** Whether every unmatched slot has a default, which a full page load needs. */
export function rendersOnFullLoad(
  node: PlanNode,
  /** Whether a modal's background fills the node's `children`. */
  hasBackground: (node: PlanNode) => boolean = () => false,
): boolean {
  if (
    node.children?.kind === 'unmatched' &&
    node.children.default === null &&
    !hasBackground(node)
  ) {
    return false;
  }
  const slots = [node.children, ...Object.values(node.slots)];
  return slots.every((slot) => {
    if (slot === null) return true;
    if (slot.kind === 'matched') return rendersOnFullLoad(slot.node, hasBackground);
    return slot.default !== null || (slot === node.children && hasBackground(node));
  });
}

/** The file of the leaf (page or route handler) the plan ends in. */
export function leafFile(node: PlanNode): string | undefined {
  if (node.leaf !== null) return node.files[node.leaf];
  if (node.children?.kind === 'matched') return leafFile(node.children.node);
  for (const slot of Object.values(node.slots)) {
    if (slot.kind === 'matched') {
      const file = leafFile(slot.node);
      if (file !== undefined) return file;
    }
  }
  return undefined;
}
