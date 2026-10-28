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

import type { ReactNode } from 'react';

export type RouteFileKind =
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

/**
 * Like a `(host=docs.example.com)` directory: routes that answer only
 * requests for these hosts, ahead of every other route. Adds nothing to URLs.
 */
export function host(
  names: string | readonly string[],
  files: RouteFiles,
  children: readonly RouteEntry[],
): RouteEntry {
  const list = typeof names === 'string' ? [names] : names;
  const invalid = list.find((name) => !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(name));
  if (list.length === 0 || invalid !== undefined) {
    throw new Error(
      `host(): ${JSON.stringify(invalid ?? '')} is not a host name; write it in lower case, without a port`,
    );
  }
  return { kind: 'group', name: `host=${list.join(',')}`, files, children };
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

/**
 * Every route of the application and its parameters, keyed by URL pattern.
 * Spark fills it in `.build/types/routes.d.ts`; until then patterns are not
 * checked.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extended by declaration merging
export interface RouteRegistry {}

type ParamValue = string | number | readonly string[];

type RegisteredPattern = Extract<keyof RouteRegistry, string>;

/**
 * The application's parallel routes, by name (`@modal` is `modal`); filled in
 * by the generated route types.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- extended by declaration merging
export interface SlotRegistry {}

/** The name of a parallel route of the application, such as `'modal'`. */
export type SlotName = [keyof SlotRegistry] extends [never]
  ? string
  : Extract<keyof SlotRegistry, string>;

/** A URL pattern of the application, such as `'/blog/[id:int]'`. */
export type RoutePattern = [RegisteredPattern] extends [never] ? string : RegisteredPattern;

/** The parameters a pattern captures. */
export type RouteParams<Pattern extends string> = Pattern extends keyof RouteRegistry
  ? RouteRegistry[Pattern]
  : Record<string, ParamValue>;

/** Props of a page component at `Pattern`. */
export type PageProps<Pattern extends RoutePattern> = {
  params: Promise<RouteParams<Pattern>>;
  /** A name given more than once in the query maps to all its values. */
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** Props of a layout component at `Pattern`, with its parallel routes. */
export type LayoutProps<Pattern extends RoutePattern, Slots extends string = never> = {
  params: Promise<RouteParams<Pattern>>;
  children: ReactNode;
} & Record<Slots, ReactNode>;

type HrefArguments<Pattern extends RoutePattern> =
  Record<string, never> extends RouteParams<Pattern>
    ? [params?: RouteParams<Pattern>]
    : [params: RouteParams<Pattern>];

/** The URL of a route: `href('/blog/[id:int]', { id: 42 })` is `/blog/42`. */
export function href<Pattern extends RoutePattern>(
  pattern: Pattern,
  ...[params]: HrefArguments<Pattern>
): string {
  const values = (params ?? {}) as Record<string, ParamValue | undefined>;
  const segments: string[] = [];
  for (const segment of pattern.split('/')) {
    if (segment === '') continue;
    const optionalRest = /^\[\[\.\.\.(\w+)(?:[:=]\w+)?\]\]$/.exec(segment);
    const rest = optionalRest ?? /^\[\.\.\.(\w+)(?:[:=]\w+)?\]$/.exec(segment);
    if (rest !== null) {
      const name = rest[1] ?? '';
      const value = values[name];
      if (value === undefined && optionalRest !== null) continue;
      if (!Array.isArray(value) || value.length === 0) {
        throw new Error(`href('${pattern}'): '${name}' needs at least one segment`);
      }
      segments.push(...(value as readonly string[]).map((part) => encodeURIComponent(part)));
      continue;
    }
    segments.push(
      segment.replace(/\[(\w+)(?:[:=]\w+)?\]/g, (_, name: string) => {
        const value = values[name];
        if (value === undefined || Array.isArray(value)) {
          throw new Error(`href('${pattern}'): '${name}' is missing`);
        }
        return encodeURIComponent(String(value));
      }),
    );
  }
  return `/${segments.join('/')}`;
}

/**
 * The registry of URL patterns for route files laid out as a routes directory,
 * as TypeScript source. `integerConverters` names the configured converters
 * whose values are numbers, besides `int`.
 */
export function routeRegistrySource(
  files: readonly string[],
  integerConverters: ReadonlySet<string> = new Set(),
): string {
  const patterns = new Map<string, string>();
  const slots = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (const part of parts) if (part.startsWith('@')) slots.add(part.slice(1));
    const name = parts.pop() ?? '';
    const base = name.slice(0, name.lastIndexOf('.'));
    if (base !== 'page' && base !== 'route') continue;
    const segments = parts.filter((part) => !part.startsWith('@') && !/^\(.*\)$/.test(part));
    const pattern = `/${segments.join('/')}`;
    const fields: string[] = [];
    for (const segment of segments) {
      for (const match of segment.matchAll(/\[(\[)?(\.\.\.)?(\w+)(?:[:=](\w+))?\]?\]/g)) {
        const [, optional, rest, parameter = '', converter = 'str'] = match;
        if (rest !== undefined) {
          fields.push(`${parameter}${optional === undefined ? '' : '?'}: string[]`);
        } else {
          fields.push(
            `${parameter}: ${converter === 'int' || integerConverters.has(converter) ? 'number' : 'string'}`,
          );
        }
      }
    }
    patterns.set(
      pattern,
      fields.length === 0 ? 'Record<string, never>' : `{ ${fields.join('; ')} }`,
    );
  }
  const entries = [...patterns.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([pattern, params]) => `    ${JSON.stringify(pattern)}: ${params};`);
  return [
    '// Generated by Spark from the route tree. Do not edit.',
    "import '@jaldis/spark/routes';",
    "import '@jaldis/spark/fetch';",
    '',
    "declare module '@jaldis/spark/routes' {",
    '  interface RouteRegistry {',
    ...entries,
    '  }',
    '  interface SlotRegistry {',
    ...[...slots].sort().map((slot) => `    ${JSON.stringify(slot)}: true;`),
    '  }',
    '}',
    '',
  ].join('\n');
}
