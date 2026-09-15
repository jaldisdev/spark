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

// Routes declared in code, as an alternative or a complement to the routes
// directory. They become the same tree a directory would: `route('/about',
// { page: './about.tsx' })` is the file `about/page.tsx`, so both kinds of
// route follow one set of rules and a clash between them is reported.

export type RouteFileKind =
  | 'page'
  | 'layout'
  | 'template'
  | 'default'
  | 'loading'
  | 'error'
  | 'not-found'
  | 'forbidden'
  | 'unauthorized'
  | 'route'
  | 'middleware';

/** Modules for the convention files of one place in the tree, as paths relative to `routes.ts`. */
export type RouteFiles = Partial<Record<RouteFileKind, string>>;

export type RouteEntry =
  | { kind: 'route'; path: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'group'; name: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'slot'; name: string; files: RouteFiles; children: readonly RouteEntry[] };

/** A path in Spark's route syntax (`/blog/[id:int]`), relative to where it is nested. */
export function route(
  path: string,
  files: RouteFiles,
  children: readonly RouteEntry[] = [],
): RouteEntry {
  return { kind: 'route', path, files, children };
}

/** Like a `(name)` directory: organises routes and may carry a layout, adds nothing to URLs. */
export function group(
  name: string,
  files: RouteFiles,
  children: readonly RouteEntry[],
): RouteEntry {
  return { kind: 'group', name, files, children };
}

/** Like an `@name` directory: a parallel route passed to the enclosing layout as `name`. */
export function slot(
  name: string,
  files: RouteFiles,
  children: readonly RouteEntry[] = [],
): RouteEntry {
  return { kind: 'slot', name, files, children };
}

export function defineRoutes(entries: readonly RouteEntry[]): readonly RouteEntry[] {
  return entries;
}

/** A route file in the virtual tree and the module that provides it. */
export type VirtualRouteFile = { path: string; module: string };

/**
 * Lay the entries out as the files a routes directory would contain.
 * `resolveModule` turns a path written in `routes.ts` into one the bundler
 * can import.
 */
export function flattenRoutes(
  entries: readonly RouteEntry[],
  resolveModule: (written: string) => string,
  directory = '',
): VirtualRouteFile[] {
  const files: VirtualRouteFile[] = [];
  for (const entry of entries) {
    let location: string;
    if (entry.kind === 'route') {
      const segments = entry.path.split('/').filter((segment) => segment !== '');
      location = [directory, ...segments].filter((part) => part !== '').join('/');
    } else {
      const name = entry.kind === 'group' ? `(${entry.name})` : `@${entry.name}`;
      location = directory === '' ? name : `${directory}/${name}`;
    }
    for (const [kind, written] of Object.entries(entry.files)) {
      const extension = written.slice(written.lastIndexOf('.') + 1);
      const file = `${kind}.${extension}`;
      files.push({
        path: location === '' ? file : `${location}/${file}`,
        module: resolveModule(written),
      });
    }
    files.push(...flattenRoutes(entry.children, resolveModule, location));
  }
  return files;
}
