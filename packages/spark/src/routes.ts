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

// Routes declared in code, instead of the `src/app` directory. They become
// the tree the directory would: `route('/about', { page: './about.tsx' })` is
// the file `about/page.tsx`, so both ways follow one set of rules.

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

/** Modules for the convention files of one place in the tree, relative to the declaring module. */
export type RouteFiles = Partial<Record<RouteFileKind, string>>;

export type RouteEntry =
  | { kind: 'route'; path: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'group'; name: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'slot'; name: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'intercept'; target: string; files: RouteFiles; children: readonly RouteEntry[] }
  | { kind: 'host'; name: string; files: RouteFiles; children: readonly RouteEntry[] };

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
 * The routes for a host configured in `spark.config.ts` (`hosts: { docs:
 * [...] }`), like the directory `src/app/docs`. Routes outside every `host()`
 * answer all other hosts, like `src/app/default`. Only at the top level.
 */
export function host(name: string, files: RouteFiles, children: readonly RouteEntry[]): RouteEntry {
  return { kind: 'host', name, files, children };
}

/** Like an `@name` directory: a parallel route passed to the enclosing layout as `name`. */
export function slot(
  name: string,
  files: RouteFiles,
  children: readonly RouteEntry[] = [],
): RouteEntry {
  return { kind: 'slot', name, files, children };
}

/**
 * An intercepting route, directly in a `slot()`: on client navigations from a
 * page its layout shows, `target` (a whole URL pattern, not a relative path)
 * shows here, over that page. Laid out as the `(.)`, `(..)` or `(...)`
 * directory that intercepts the same URL from the slot.
 */
export function intercept(
  target: RoutePattern,
  files: RouteFiles,
  children: readonly RouteEntry[] = [],
): RouteEntry {
  return { kind: 'intercept', target, files, children };
}

export function defineRoutes(entries: readonly RouteEntry[]): readonly RouteEntry[] {
  return entries;
}

/** A route file in the virtual tree and the module that provides it. */
export type VirtualRouteFile = { path: string; module: string };

/**
 * Lay the entries out as the files `src/app` would contain. `resolveModule`
 * turns a path written in the declarations into one the bundler can import;
 * `hosts` are the names configured in `spark.config.ts`.
 */
export function flattenRoutes(
  entries: readonly RouteEntry[],
  resolveModule: (written: string) => string,
  hosts: ReadonlySet<string> = new Set(),
): VirtualRouteFile[] {
  const files: VirtualRouteFile[] = [];
  for (const entry of entries) {
    if (entry.kind === 'host') {
      if (!hosts.has(entry.name)) {
        const configured = [...hosts].map((name) => JSON.stringify(name)).join(', ');
        throw new Error(
          `host(${JSON.stringify(entry.name)}): ${
            hosts.size === 0
              ? 'spark.config.ts configures no hosts'
              : `spark.config.ts configures only ${configured}`
          }`,
        );
      }
      files.push(
        ...layOut(
          [{ ...entry, kind: 'route', path: '/' }],
          resolveModule,
          entry.name,
          [],
          undefined,
        ),
      );
    } else {
      files.push(
        ...layOut([entry], resolveModule, hosts.size === 0 ? '' : 'default', [], undefined),
      );
    }
  }
  return files;
}

function urlSegments(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '');
}

/**
 * The directory name that intercepts `target` from a slot of the layout at
 * `layoutUrl`: the marker for the URL segments both share, then the rest.
 */
function interceptingDirectory(target: string, layoutUrl: readonly string[]): string {
  const segments = urlSegments(target);
  let shared = 0;
  while (
    shared < layoutUrl.length &&
    shared < segments.length &&
    segments[shared] === layoutUrl[shared]
  ) {
    shared += 1;
  }
  const rest = segments.slice(shared);
  if (rest.length === 0) {
    throw new Error(
      `intercept(${JSON.stringify(target)}): a slot of /${layoutUrl.join('/')} cannot intercept its own layout's URL or one above it`,
    );
  }
  const marker =
    shared === layoutUrl.length
      ? '(.)'
      : shared === 0
        ? '(...)'
        : '(..)'.repeat(layoutUrl.length - shared);
  return `${marker}${rest.join('/')}`;
}

function layOut(
  entries: readonly RouteEntry[],
  resolveModule: (written: string) => string,
  directory: string,
  url: readonly string[],
  /** Set when `entries` sit directly in a slot. */
  parent: 'slot' | undefined,
): VirtualRouteFile[] {
  const files: VirtualRouteFile[] = [];
  for (const entry of entries) {
    let location: string;
    let entryUrl = url;
    if (entry.kind === 'host') {
      throw new Error(`host(${JSON.stringify(entry.name)}) can only be at the top level`);
    } else if (entry.kind === 'route') {
      const segments = urlSegments(entry.path);
      location = [directory, ...segments].filter((part) => part !== '').join('/');
      entryUrl = [...url, ...segments];
    } else if (entry.kind === 'intercept') {
      if (parent !== 'slot') {
        throw new Error(`intercept(${JSON.stringify(entry.target)}) must sit directly in a slot()`);
      }
      const name = interceptingDirectory(entry.target, url);
      location = directory === '' ? name : `${directory}/${name}`;
      entryUrl = urlSegments(entry.target);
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
    files.push(
      ...layOut(
        entry.children,
        resolveModule,
        location,
        entryUrl,
        entry.kind === 'slot' ? 'slot' : undefined,
      ),
    );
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

/** What a route parameter holds: text, a number for `int`, or the segments of a catch-all. */
export type ParamValue = string | number | readonly string[];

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
 * The registry of URL patterns for route files laid out as in `src/app`, as
 * TypeScript source. `integerConverters` names the configured converters
 * whose values are numbers, besides `int`; `hostTrees` says the files sit in
 * the trees of configured hosts.
 */
export function routeRegistrySource(
  files: readonly string[],
  integerConverters: ReadonlySet<string> = new Set(),
  hostTrees = false,
): string {
  const patterns = new Map<string, string>();
  const slots = new Set<string>();
  for (const file of files) {
    // With hosts configured, the first directory names the tree, not a
    // segment; a URL in several trees is one pattern.
    const parts = file.split('/').slice(hostTrees ? 1 : 0);
    for (const part of parts) if (part.startsWith('@')) slots.add(part.slice(1));
    const name = parts.pop() ?? '';
    const base = name.slice(0, name.lastIndexOf('.'));
    if (base !== 'page' && base !== 'route') continue;
    // An intercepting route stands in for a URL a page of its own answers.
    if (parts.some((part) => /^\(\.{1,3}\)/.test(part))) continue;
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
