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

import type { UserConfig } from 'vite';

/** A converter routes can name, as in `[id:hex]`. */
export type ConverterConfig = {
  /** A regular expression (Rust syntax) the whole segment must match. */
  pattern: string;
  /**
   * Lower is more specific when sibling routes compete: `int` and `uuid` are
   * 10, `slug` 40, `str` 50. Defaults to 30.
   */
  rank?: number;
  /**
   * What the application receives. `integer` converters must not match more
   * than 15 digits, so every value is exact as a JavaScript number.
   */
  type?: 'text' | 'integer';
};

/**
 * A request property a rule depends on. `value` is a regular expression (Rust
 * syntax) the whole property must match; its named groups (`(?<name>…)`) can
 * be used in the destination as `[name]`. In `has`, a condition without a
 * value makes the property available under its key.
 */
export type Condition =
  | { type: 'header' | 'cookie' | 'query'; key: string; value?: string }
  | { type: 'host'; value: string };

/**
 * `source` is written like a route (`/blog/[id:int]`, `/docs/[...rest]`) and
 * may use the configured converters; `destination` names what it captured as
 * `[id]` or `[...rest]`. The request's query is kept, except for parameters
 * the destination sets itself.
 */
export type Redirect = {
  source: string;
  /** A path, or an http(s) URL on another site. */
  destination: string;
  has?: Condition[];
  missing?: Condition[];
} & ({ permanent: boolean } | { statusCode: 301 | 302 | 303 | 307 | 308 });

/** Written like a {@link Redirect}; the browser keeps showing the original URL. */
export type Rewrite = {
  source: string;
  /** A path on this server. */
  destination: string;
  has?: Condition[];
  missing?: Condition[];
};

/** When rewrites apply, relative to static files and routes. */
export type RewritePhases = {
  /** Before static files and routes are looked up. */
  beforeFiles?: Rewrite[];
  /** After static files and routes made only of fixed text, before dynamic routes. */
  afterFiles?: Rewrite[];
  /** When no route matched. */
  fallback?: Rewrite[];
};

/** Headers for every response whose path matches; values may use `[name]`. */
export type HeaderRule = {
  source: string;
  headers: { key: string; value: string }[];
  has?: Condition[];
  missing?: Condition[];
};

/**
 * Which requests a middleware runs for: patterns written like routes
 * (`/account/[[...rest]]`), optionally with conditions. A request matching
 * any entry runs it.
 */
export type MatcherEntry = string | { source: string; has?: Condition[]; missing?: Condition[] };
export type Matcher = MatcherEntry | MatcherEntry[];

/** A matcher entry with its conditions spelled out, as the server reads it. */
export type NormalizedMatcher = { source: string; has: Condition[]; missing: Condition[] };

/**
 * A global middleware module: a path relative to the project root or a
 * package (`@jaldis/spark/middleware/…`). `matcher` replaces the one the
 * module exports.
 */
export type MiddlewareEntry = string | { module: string; matcher?: Matcher; prerendered?: boolean };

type Resolvable<T> = T | (() => T | Promise<T>);

export type SparkConfig = {
  /**
   * Sites served by one application, by host: `src/app/<name>` holds the
   * routes for the host names listed, and `src/app/default` those for every
   * other host. `default` is therefore not a name to configure. A name with
   * an empty list is a tree only Rust middleware assigns requests to
   * (`spark::hosts::answer_with`), for hosts no configuration can list.
   */
  hosts?: Record<string, string | readonly string[]>;
  converters?: Record<string, ConverterConfig>;
  /**
   * Variables server JavaScript may read from `process.env`, by name. Their
   * values come from the server's environment when it starts; every other
   * variable stays out of the isolates.
   */
  environment?: readonly string[];
  redirects?: Resolvable<Redirect[]>;
  /** A list is the same as `{ afterFiles: list }`. */
  rewrites?: Resolvable<Rewrite[] | RewritePhases>;
  headers?: Resolvable<HeaderRule[]>;
  /**
   * The global middleware stack, outermost first. When set, `src/middleware.ts`
   * is not loaded.
   */
  middleware?: MiddlewareEntry[];
  kv?: {
    /** Put before every key, so applications can share one Redis server. Defaults to `spark:`. */
    prefix?: string;
  };
  /** Whether responses carry `Server: spark`. Defaults to `true`. */
  serverHeader?: boolean;
  /**
   * Whether the browser's React tree runs in `<StrictMode>`, which in
   * development renders twice and mounts effects twice to expose impure
   * components and missing cleanups. Defaults to `true`; production is the
   * same either way.
   */
  reactStrictMode?: boolean;
  /**
   * Whether components are compiled with the React Compiler, which memoizes
   * them so they re-render less. Defaults to `false`. Results are cached in
   * `.build/cache`, so a build compiles only the files that changed.
   */
  reactCompiler?: boolean;
  /**
   * Expressions replaced in the code as it is built, such as
   * `{ API_URL: 'https://…', 'process.env.REGION': 'eu' }`. The values are
   * written into the code as JSON.
   */
  define?: Record<string, unknown>;
  /**
   * Vite settings for what Spark does not cover itself, such as plugins for
   * other file types. Merged into the configuration Spark gives Vite; module
   * aliases come from `paths` in `tsconfig.json`.
   */
  vite?: UserConfig;
  /** How `spark dev` behaves. */
  dev?: {
    /**
     * Files or directories, relative to the project, whose changes restart the
     * server and reload the page: data the server reads when it starts, such
     * as translations.
     */
    restartOn?: string[];
  };
  /**
   * Whether responses for prerendered pages say how they were served, in
   * `spark-cache`: `HIT`, `STALE` (served while it renders again) or `MISS`
   * (rendered for this request). Defaults to `true`.
   */
  cacheHeader?: boolean;
  /** How `fetch` keeps the responses it may cache. */
  fetchCache?: {
    /**
     * `memory` (the default) keeps them in each instance; `kv` in the shared
     * store, which the server must then have (`spark start --kv`).
     */
    store?: 'memory' | 'kv';
    /** The most memory cached bodies may take. Defaults to 64 MiB. */
    maxMemoryBytes?: number;
  };
  /** What `<Image>` and the `/_spark/image` endpoint produce, and from where. */
  images?: {
    /** Widths for images spanning a share of the viewport. */
    deviceSizes?: number[];
    /** Widths for images of a fixed size, below the device sizes. */
    imageSizes?: number[];
    /** Qualities `<Image quality>` may ask for. Defaults to `[75]`. */
    qualities?: number[];
    /** Formats offered to browsers that accept them, preferred first. Defaults to WebP. */
    formats?: Array<'image/avif' | 'image/webp'>;
    /** Where remote images may come from; others are refused. */
    remotePatterns?: RemotePattern[];
    /** The least seconds a resized image is kept. Defaults to four hours. */
    minimumCacheTTL?: number;
    /**
     * The most disk space resized images take; the least recently used go
     * first. Defaults to 512 MiB; `0` keeps none.
     */
    maxCacheBytes?: number;
  };
  /** Defaults for `spark start`; its options take precedence. */
  server?: {
    host?: string;
    port?: number;
    /** V8 isolates rendering in parallel. Defaults to one per CPU. */
    isolates?: number;
  };
  /** Which requests may run server actions. */
  actions?: {
    /** The largest request body an action accepts, in bytes. Defaults to 1 MiB. */
    maxBodyBytes?: number;
    /**
     * Hosts other than the request's own whose pages may call actions, as
     * `Origin` names them: `proxy.example.com`, `example.com:8443`. `*` stands
     * for one label, as in `*.example.com`.
     */
    allowedOrigins?: string[];
  };
  /**
   * Lifetimes `cacheLife()` can name, in seconds: `{ blog: { stale: 60,
   * revalidate: 900, expire: 86_400 } }`. Fields left out come from
   * `default`; the built-in profiles (`default`, `seconds`, `minutes`,
   * `hours`, `days`, `weeks`, `max`) may be redefined. `Infinity` is never.
   */
  cacheLife?: Record<string, Partial<CacheLifetime>>;
  /**
   * Prerender every page as a static shell: what does not read the request
   * is rendered once, by the build, and what does is a hole each request
   * fills in, behind a `<Suspense>` boundary. Pages then cache with
   * `'use cache'` and `cacheLife` instead of `export const prerender` and
   * `export const revalidate`. Defaults to `false`.
   */
  cacheComponents?: boolean;
  /**
   * Seconds the cached functions of a static shell may take while it renders
   * before the build gives up on them: one that never finishes waits for the
   * request. Defaults to 50.
   */
  prerenderTimeout?: number;
  /**
   * A path the application is served under, such as `/docs`. Paths in the
   * application (links, redirects, rewrites, `router.push`) leave it out;
   * Spark adds it to the URLs it sends to the browser.
   */
  basePath?: string;
};

/** How long a cached result lasts, in seconds; `Infinity` for never. */
export type CacheLifetime = {
  /** How long the browser may show it without asking the server. */
  stale: number;
  /** How long the server serves it before computing it again in the background. */
  revalidate: number;
  /** How long it may be served at all; past it, it is computed while the request waits. */
  expire: number;
};

export const BUILT_IN_CACHE_PROFILES: Readonly<Record<string, CacheLifetime>> = {
  default: { stale: 300, revalidate: 900, expire: Infinity },
  seconds: { stale: 30, revalidate: 1, expire: 60 },
  minutes: { stale: 300, revalidate: 60, expire: 3600 },
  hours: { stale: 300, revalidate: 3600, expire: 86_400 },
  days: { stale: 300, revalidate: 86_400, expire: 604_800 },
  weeks: { stale: 300, revalidate: 604_800, expire: 2_592_000 },
  max: { stale: 300, revalidate: 2_592_000, expire: 31_536_000 },
};

/** A lifetime as the build writes it: `null` for never, which JSON cannot hold. */
export type WrittenCacheLifetime = {
  stale: number | null;
  revalidate: number | null;
  expire: number | null;
};

export function defineConfig(config: SparkConfig): SparkConfig {
  return config;
}

/** The parts of the configuration the server applies, as it reads them. */
export type ServerConfig = {
  hosts: Record<string, string[]>;
  converters: Record<string, { pattern: string; rank: number; type: 'text' | 'integer' }>;
  environment: string[];
  redirects: {
    source: string;
    destination: string;
    statusCode: number;
    has: Condition[];
    missing: Condition[];
  }[];
  rewrites: Required<{ [Phase in keyof RewritePhases]: Required<Rewrite>[] }>;
  headers: Required<HeaderRule>[];
  server: { host?: string; port?: number; isolates?: number };
  kv: { prefix?: string };
  fetchCache: { store?: 'memory' | 'kv'; maxMemoryBytes?: number };
  images: Required<NonNullable<SparkConfig['images']>>;
  serverHeader: boolean;
  cacheHeader: boolean;
  actions: Required<NonNullable<SparkConfig['actions']>>;
  /** `''` when the application is served from the root. */
  basePath: string;
  /** Whether every page is prerendered as a static shell. */
  cacheComponents: boolean;
  /**
   * Identifies the browser code of a production build, so pages from an
   * earlier build load anew instead of mixing with this one. Set by the
   * build once the browser bundle is written.
   */
  buildId?: string;
};

/**
 * A remote image source. `hostname` and `pathname` may use `*` for one label
 * or segment and `**` for any number of them.
 */
export type RemotePattern = {
  protocol?: 'http' | 'https';
  hostname: string;
  port?: string;
  pathname?: string;
  search?: string;
};

export const IMAGE_DEFAULTS: ServerConfig['images'] = {
  deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
  imageSizes: [32, 48, 64, 96, 128, 256, 384],
  qualities: [75],
  formats: ['image/webp'],
  remotePatterns: [],
  minimumCacheTTL: 4 * 60 * 60,
  maxCacheBytes: 512 * 1024 * 1024,
};

/** The configuration with every setting checked and defaulted. */
export type ResolvedConfig = {
  /** `undefined` when the configuration leaves the stack to `src/middleware.ts`. */
  middleware:
    | {
        module: string;
        matcher: NormalizedMatcher[] | undefined;
        prerendered: boolean | undefined;
      }[]
    | undefined;
  /** For `spark dev` only; the server never reads it. */
  dev: { restartOn: string[] };
  /** For the browser's bundle, where it decides whether React runs in `<StrictMode>`. */
  reactStrictMode: boolean;
  /** How the code is built; the server never reads it. */
  build: {
    reactCompiler: boolean;
    /** Each value as the code it replaces with: JSON. */
    define: Record<string, string>;
    vite: UserConfig;
    /** Every profile `cacheLife()` can name, built-in ones included. */
    cacheLife: Record<string, WrittenCacheLifetime>;
    /** Seconds a shell's cached functions may take. */
    prerenderTimeout: number;
  };
  server: ServerConfig;
};

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const BUILT_IN_CONVERTERS = new Set(['int', 'uuid', 'slug', 'str', 'path']);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_CONVERTER_RANK = 30;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(where: string, message: string): never {
  throw new ConfigError(`spark.config: ${where} ${message}`);
}

function checkKeys(
  value: Record<string, unknown>,
  where: string,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail(where === '' ? key : `${where}.${key}`, `is not a setting Spark knows`);
    }
  }
}

function record(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) fail(where, 'must be an object');
  return value;
}

function string(value: unknown, where: string): string {
  if (typeof value !== 'string' || value === '') fail(where, 'must be a non-empty string');
  return value;
}

function optionalString(value: unknown, where: string): string | undefined {
  return value === undefined ? undefined : string(value, where);
}

function integer(value: unknown, where: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    fail(where, `must be a whole number from ${String(minimum)} to ${String(maximum)}`);
  }
  return value;
}

function definitions(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const entries = Object.entries(record(value, 'define'));
  return Object.fromEntries(
    entries.map(([name, replacement]) => {
      const json = JSON.stringify(replacement) as string | undefined;
      if (json === undefined) fail(`define.${name}`, 'must be a value JSON can write');
      return [name, json];
    }),
  );
}

function viteSettings(value: unknown): UserConfig {
  if (value === undefined) return {};
  // Vite checks its own settings; Spark only needs them to be an object.
  return record(value, 'vite');
}

function devSettings(value: unknown): ResolvedConfig['dev'] {
  if (value === undefined) return { restartOn: [] };
  const settings = record(value, 'dev');
  checkKeys(settings, 'dev', ['restartOn']);
  const restartOn = settings['restartOn'];
  if (restartOn === undefined) return { restartOn: [] };
  return {
    restartOn: list(restartOn, 'dev.restartOn').map((entry, index) => {
      const at = `dev.restartOn[${String(index)}]`;
      const text = string(entry, at);
      if (text.trim() === '') fail(at, 'must name a file or directory');
      return text;
    }),
  };
}

function flag(value: unknown, where: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(where, 'must be true or false');
  return value;
}

function optionalInteger(
  value: unknown,
  where: string,
  minimum: number,
  maximum: number,
): number | undefined {
  return value === undefined ? undefined : integer(value, where, minimum, maximum);
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(where, 'must be a list');
  return value;
}

function path(value: unknown, where: string): string {
  const text = string(value, where);
  if (!text.startsWith('/')) fail(where, `must start with "/" (got ${JSON.stringify(text)})`);
  return text;
}

function destination(value: unknown, where: string): string {
  const text = string(value, where);
  if (!text.startsWith('/') && !/^https?:\/\//.test(text)) {
    fail(where, `must be a path starting with "/" or an http(s) URL (got ${JSON.stringify(text)})`);
  }
  return text;
}

function conditions(value: unknown, where: string): Condition[] {
  if (value === undefined) return [];
  return list(value, where).map((entry, index) => {
    const at = `${where}[${String(index)}]`;
    const condition = record(entry, at);
    checkKeys(condition, at, ['type', 'key', 'value']);
    const type = condition['type'];
    const value = optionalString(condition['value'], `${at}.value`);
    if (type === 'host') {
      if (condition['key'] !== undefined) fail(`${at}.key`, 'is not used by host conditions');
      if (value === undefined) fail(`${at}.value`, 'is required for host conditions');
      return { type, value };
    }
    if (type === 'header' || type === 'cookie' || type === 'query') {
      const key = string(condition['key'], `${at}.key`);
      return value === undefined ? { type, key } : { type, key, value };
    }
    return fail(`${at}.type`, 'must be "header", "cookie", "query" or "host"');
  });
}

async function resolve(value: unknown, where: string): Promise<unknown> {
  if (typeof value !== 'function') return value;
  // `typeof` only narrows to `Function`, whose calls are untyped; the
  // configuration's functions take no arguments.
  const run = value as () => unknown;
  try {
    return await run();
  } catch (error) {
    throw new ConfigError(`spark.config: ${where}() failed`, { cause: error });
  }
}

function environment(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail('environment', 'must be a list of variable names');
  return value.map((name: unknown, index) => {
    const at = `environment[${String(index)}]`;
    const checked = string(name, at);
    if (!/^[A-Z_][A-Z0-9_]*$/.test(checked))
      fail(at, `${JSON.stringify(checked)} is not an environment variable's name`);
    return checked;
  });
}

function converters(value: unknown): ServerConfig['converters'] {
  if (value === undefined) return {};
  const entries = record(value, 'converters');
  return Object.fromEntries(
    Object.entries(entries).map(([name, entry]) => {
      const at = `converters.${name}`;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        fail(at, 'must be named with letters, digits and "_", not starting with a digit');
      }
      if (BUILT_IN_CONVERTERS.has(name)) fail(at, 'would replace a built-in converter');
      const converter = record(entry, at);
      checkKeys(converter, at, ['pattern', 'rank', 'type']);
      const type = converter['type'] ?? 'text';
      if (type !== 'text' && type !== 'integer') fail(`${at}.type`, 'must be "text" or "integer"');
      return [
        name,
        {
          pattern: string(converter['pattern'], `${at}.pattern`),
          rank: optionalInteger(converter['rank'], `${at}.rank`, 1, 89) ?? DEFAULT_CONVERTER_RANK,
          type,
        },
      ];
    }),
  );
}

function redirects(value: unknown): ServerConfig['redirects'] {
  if (value === undefined) return [];
  return list(value, 'redirects').map((entry, index) => {
    const at = `redirects[${String(index)}]`;
    const redirect = record(entry, at);
    checkKeys(redirect, at, ['source', 'destination', 'permanent', 'statusCode', 'has', 'missing']);
    const permanent = redirect['permanent'];
    const statusCode = redirect['statusCode'];
    let status: number;
    if (permanent !== undefined && statusCode !== undefined) {
      fail(at, 'must set either permanent or statusCode, not both');
    } else if (typeof permanent === 'boolean') {
      status = permanent ? 308 : 307;
    } else if (permanent !== undefined) {
      fail(`${at}.permanent`, 'must be true or false');
    } else if (typeof statusCode === 'number' && REDIRECT_STATUSES.has(statusCode)) {
      status = statusCode;
    } else if (statusCode !== undefined) {
      fail(`${at}.statusCode`, 'must be 301, 302, 303, 307 or 308');
    } else {
      fail(at, 'must set permanent or statusCode');
    }
    return {
      source: path(redirect['source'], `${at}.source`),
      destination: destination(redirect['destination'], `${at}.destination`),
      statusCode: status,
      has: conditions(redirect['has'], `${at}.has`),
      missing: conditions(redirect['missing'], `${at}.missing`),
    };
  });
}

function rewriteList(value: unknown, where: string): Required<Rewrite>[] {
  if (value === undefined) return [];
  return list(value, where).map((entry, index) => {
    const at = `${where}[${String(index)}]`;
    const rewrite = record(entry, at);
    checkKeys(rewrite, at, ['source', 'destination', 'has', 'missing']);
    return {
      source: path(rewrite['source'], `${at}.source`),
      destination: path(rewrite['destination'], `${at}.destination`),
      has: conditions(rewrite['has'], `${at}.has`),
      missing: conditions(rewrite['missing'], `${at}.missing`),
    };
  });
}

function rewrites(value: unknown): ServerConfig['rewrites'] {
  if (Array.isArray(value)) {
    return { beforeFiles: [], afterFiles: rewriteList(value, 'rewrites'), fallback: [] };
  }
  if (value === undefined) return { beforeFiles: [], afterFiles: [], fallback: [] };
  const phases = record(value, 'rewrites');
  checkKeys(phases, 'rewrites', ['beforeFiles', 'afterFiles', 'fallback']);
  return {
    beforeFiles: rewriteList(phases['beforeFiles'], 'rewrites.beforeFiles'),
    afterFiles: rewriteList(phases['afterFiles'], 'rewrites.afterFiles'),
    fallback: rewriteList(phases['fallback'], 'rewrites.fallback'),
  };
}

function headerRules(value: unknown): ServerConfig['headers'] {
  if (value === undefined) return [];
  return list(value, 'headers').map((entry, index) => {
    const at = `headers[${String(index)}]`;
    const rule = record(entry, at);
    checkKeys(rule, at, ['source', 'headers', 'has', 'missing']);
    return {
      source: path(rule['source'], `${at}.source`),
      headers: list(rule['headers'], `${at}.headers`).map((header, position) => {
        const where = `${at}.headers[${String(position)}]`;
        const pair = record(header, where);
        checkKeys(pair, where, ['key', 'value']);
        const key = string(pair['key'], `${where}.key`);
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key))
          fail(`${where}.key`, 'is not a header name');
        const headerValue = pair['value'];
        if (typeof headerValue !== 'string' || /[\r\n]/.test(headerValue)) {
          fail(`${where}.value`, 'must be a string without line breaks');
        }
        return { key, value: headerValue };
      }),
      has: conditions(rule['has'], `${at}.has`),
      missing: conditions(rule['missing'], `${at}.missing`),
    };
  });
}

function fetchCacheSettings(value: unknown): ServerConfig['fetchCache'] {
  if (value === undefined) return {};
  const settings = record(value, 'fetchCache');
  checkKeys(settings, 'fetchCache', ['store', 'maxMemoryBytes']);
  const store = settings['store'];
  if (store !== undefined && store !== 'memory' && store !== 'kv') {
    fail('fetchCache.store', 'must be "memory" or "kv"');
  }
  const maxMemoryBytes = optionalInteger(
    settings['maxMemoryBytes'],
    'fetchCache.maxMemoryBytes',
    0,
    Number.MAX_SAFE_INTEGER,
  );
  return {
    ...(store === undefined ? {} : { store }),
    ...(maxMemoryBytes === undefined ? {} : { maxMemoryBytes }),
  };
}

function integers(value: unknown, where: string, minimum: number, maximum: number): number[] {
  const values = list(value, where).map(
    (item, index) =>
      optionalInteger(item, `${where}[${String(index)}]`, minimum, maximum) ??
      fail(`${where}[${String(index)}]`, 'must be a whole number'),
  );
  return values;
}

function imagesSettings(value: unknown): ServerConfig['images'] {
  if (value === undefined) return IMAGE_DEFAULTS;
  const settings = record(value, 'images');
  checkKeys(settings, 'images', [
    'deviceSizes',
    'imageSizes',
    'qualities',
    'formats',
    'remotePatterns',
    'minimumCacheTTL',
    'maxCacheBytes',
  ]);
  const deviceSizes =
    settings['deviceSizes'] === undefined
      ? IMAGE_DEFAULTS.deviceSizes
      : integers(settings['deviceSizes'], 'images.deviceSizes', 1, 16384);
  if (deviceSizes.length === 0) fail('images.deviceSizes', 'must not be empty');
  const qualities =
    settings['qualities'] === undefined
      ? IMAGE_DEFAULTS.qualities
      : integers(settings['qualities'], 'images.qualities', 1, 100);
  if (qualities.length === 0) fail('images.qualities', 'must not be empty');
  const formats =
    settings['formats'] === undefined
      ? IMAGE_DEFAULTS.formats
      : list(settings['formats'], 'images.formats').map((format, index) => {
          if (format !== 'image/avif' && format !== 'image/webp') {
            fail(`images.formats[${String(index)}]`, 'must be "image/avif" or "image/webp"');
          }
          return format;
        });
  const remotePatterns =
    settings['remotePatterns'] === undefined
      ? []
      : list(settings['remotePatterns'], 'images.remotePatterns').map(
          (entry, index): RemotePattern => {
            const at = `images.remotePatterns[${String(index)}]`;
            const pattern = record(entry, at);
            checkKeys(pattern, at, ['protocol', 'hostname', 'port', 'pathname', 'search']);
            const given = pattern['protocol'];
            const protocol =
              given === undefined || given === 'http' || given === 'https'
                ? given
                : fail(`${at}.protocol`, 'must be "http" or "https"');
            const hostname = string(pattern['hostname'], `${at}.hostname`);
            if (hostname === '' || hostname.includes('/'))
              fail(`${at}.hostname`, 'must be a host name');
            const port = optionalString(pattern['port'], `${at}.port`);
            const pathname = optionalString(pattern['pathname'], `${at}.pathname`);
            if (pathname !== undefined && !pathname.startsWith('/')) {
              fail(`${at}.pathname`, 'must start with /');
            }
            const search = optionalString(pattern['search'], `${at}.search`);
            return {
              ...(protocol === undefined ? {} : { protocol }),
              hostname,
              ...(port === undefined ? {} : { port }),
              ...(pathname === undefined ? {} : { pathname }),
              ...(search === undefined ? {} : { search }),
            };
          },
        );
  return {
    deviceSizes,
    imageSizes:
      settings['imageSizes'] === undefined
        ? IMAGE_DEFAULTS.imageSizes
        : integers(settings['imageSizes'], 'images.imageSizes', 1, 16384),
    qualities,
    formats,
    remotePatterns,
    minimumCacheTTL:
      optionalInteger(settings['minimumCacheTTL'], 'images.minimumCacheTTL', 0, 31_536_000) ??
      IMAGE_DEFAULTS.minimumCacheTTL,
    maxCacheBytes:
      optionalInteger(
        settings['maxCacheBytes'],
        'images.maxCacheBytes',
        0,
        Number.MAX_SAFE_INTEGER,
      ) ?? IMAGE_DEFAULTS.maxCacheBytes,
  };
}

function kvSettings(value: unknown): ServerConfig['kv'] {
  if (value === undefined) return {};
  const settings = record(value, 'kv');
  checkKeys(settings, 'kv', ['prefix']);
  const prefix = optionalString(settings['prefix'], 'kv.prefix');
  return prefix === undefined ? {} : { prefix };
}

function serverSettings(value: unknown): ServerConfig['server'] {
  if (value === undefined) return {};
  const settings = record(value, 'server');
  checkKeys(settings, 'server', ['host', 'port', 'isolates']);
  const host = optionalString(settings['host'], 'server.host');
  const port = optionalInteger(settings['port'], 'server.port', 0, 65535);
  const isolates = optionalInteger(settings['isolates'], 'server.isolates', 1, 1024);
  return {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(isolates === undefined ? {} : { isolates }),
  };
}

export const DEFAULT_ACTION_BODY_BYTES = 1024 * 1024;

const ORIGIN_LABEL = /^(\*|[a-z0-9]([a-z0-9-]*[a-z0-9])?)$/;

function allowedOrigin(value: unknown, where: string): string {
  const text = string(value, where);
  const [host = '', port, ...rest] = text.split(':');
  const valid =
    rest.length === 0 &&
    host.split('.').every((label) => ORIGIN_LABEL.test(label)) &&
    (port === undefined || /^[0-9]{1,5}$/.test(port));
  if (!valid) {
    fail(
      where,
      `(${JSON.stringify(text)}) must be a host name in lower case, with an optional port, where "*" may stand for one label`,
    );
  }
  return text;
}

function actionSettings(value: unknown): ServerConfig['actions'] {
  const defaults = { maxBodyBytes: DEFAULT_ACTION_BODY_BYTES, allowedOrigins: [] };
  if (value === undefined) return defaults;
  const settings = record(value, 'actions');
  checkKeys(settings, 'actions', ['maxBodyBytes', 'allowedOrigins']);
  const allowedOrigins = settings['allowedOrigins'];
  return {
    maxBodyBytes:
      optionalInteger(
        settings['maxBodyBytes'],
        'actions.maxBodyBytes',
        1,
        Number.MAX_SAFE_INTEGER,
      ) ?? defaults.maxBodyBytes,
    allowedOrigins:
      allowedOrigins === undefined
        ? []
        : list(allowedOrigins, 'actions.allowedOrigins').map((entry, index) =>
            allowedOrigin(entry, `actions.allowedOrigins[${String(index)}]`),
          ),
  };
}

function basePath(value: unknown): string {
  if (value === undefined || value === '') return '';
  const text = path(value, 'basePath');
  if (text.endsWith('/')) fail('basePath', `must not end with "/" (got ${JSON.stringify(text)})`);
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(text)) {
    fail(
      'basePath',
      `must be segments of letters, digits, ".", "_", "~" and "-" (got ${JSON.stringify(text)})`,
    );
  }
  return text;
}

function lifetimeSeconds(value: unknown, where: string): number | undefined {
  if (value === undefined || value === Infinity) return value;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(where, 'must be a whole number of seconds, at least 0, or Infinity');
  }
  return value;
}

function cacheProfiles(value: unknown): ResolvedConfig['build']['cacheLife'] {
  const given = value === undefined ? {} : record(value, 'cacheLife');
  const partial = (name: string): Partial<CacheLifetime> => {
    const entry = given[name];
    if (entry === undefined) return {};
    const at = `cacheLife.${name}`;
    const fields = record(entry, at);
    checkKeys(fields, at, ['stale', 'revalidate', 'expire']);
    const stale = lifetimeSeconds(fields['stale'], `${at}.stale`);
    const revalidate = lifetimeSeconds(fields['revalidate'], `${at}.revalidate`);
    const expire = lifetimeSeconds(fields['expire'], `${at}.expire`);
    return {
      ...(stale === undefined ? {} : { stale }),
      ...(revalidate === undefined ? {} : { revalidate }),
      ...(expire === undefined ? {} : { expire }),
    };
  };
  for (const name of Object.keys(given)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) {
      fail(
        `cacheLife.${name}`,
        'must be named with letters, digits, "_" and "-", starting with a letter',
      );
    }
  }
  const builtInDefault = BUILT_IN_CACHE_PROFILES['default'];
  if (builtInDefault === undefined) throw new Error('the default cache profile is missing');
  const defaults: CacheLifetime = { ...builtInDefault, ...partial('default') };
  const names = new Set([...Object.keys(BUILT_IN_CACHE_PROFILES), ...Object.keys(given)]);
  return Object.fromEntries(
    [...names].map((name) => {
      // A redefined profile starts from `default`, as a new one does.
      const lifetime: CacheLifetime =
        name === 'default'
          ? defaults
          : name in given
            ? { ...defaults, ...partial(name) }
            : (BUILT_IN_CACHE_PROFILES[name] ?? defaults);
      if (lifetime.expire !== Infinity && lifetime.expire <= lifetime.revalidate) {
        fail(
          `cacheLife.${name}.expire`,
          `(${String(lifetime.expire)}) must be longer than revalidate (${String(lifetime.revalidate)})`,
        );
      }
      const written = (seconds: number): number | null => (seconds === Infinity ? null : seconds);
      return [
        name,
        {
          stale: written(lifetime.stale),
          revalidate: written(lifetime.revalidate),
          expire: written(lifetime.expire),
        },
      ];
    }),
  );
}

/** A middleware matcher in the form the server reads; errors name `where`. */
export function normalizeMatcher(value: unknown, where: string): NormalizedMatcher[] {
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length === 0) fail(where, 'must list at least one pattern');
  return entries.map((entry, index) => {
    const at = Array.isArray(value) ? `${where}[${String(index)}]` : where;
    if (typeof entry === 'string') return { source: path(entry, at), has: [], missing: [] };
    const matcher = record(entry, at);
    checkKeys(matcher, at, ['source', 'has', 'missing']);
    return {
      source: path(matcher['source'], `${at}.source`),
      has: conditions(matcher['has'], `${at}.has`),
      missing: conditions(matcher['missing'], `${at}.missing`),
    };
  });
}

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

function hosts(value: unknown): ServerConfig['hosts'] {
  if (value === undefined) return {};
  const claimed = new Map<string, string>();
  return Object.fromEntries(
    Object.entries(record(value, 'hosts')).map(([name, names]) => {
      const at = `hosts.${name}`;
      if (name === 'default') {
        fail(at, 'is not configured: src/app/default answers every host the setting does not name');
      }
      if (!/^[a-z0-9-]+$/.test(name)) {
        fail(
          at,
          'must be named with lowercase letters, digits and "-": it is the directory under src/app',
        );
      }
      // An empty list declares a tree only Rust middleware assigns requests to
      const listed = typeof names === 'string' ? [names] : list(names, at);
      const checked = listed.map((host, index) => {
        const where = typeof names === 'string' ? at : `${at}[${String(index)}]`;
        const text = string(host, where);
        if (!HOST_NAME.test(text)) {
          fail(
            where,
            `(${JSON.stringify(text)}) must be a host name in lower case, without a port`,
          );
        }
        const other = claimed.get(text);
        if (other !== undefined)
          fail(where, `(${JSON.stringify(text)}) is already one of hosts.${other}`);
        claimed.set(text, name);
        return text;
      });
      return [name, checked];
    }),
  );
}

function middlewareStack(value: unknown): ResolvedConfig['middleware'] {
  if (value === undefined) return undefined;
  return list(value, 'middleware').map((entry, index) => {
    const at = `middleware[${String(index)}]`;
    if (typeof entry === 'string') {
      return { module: string(entry, at), matcher: undefined, prerendered: undefined };
    }
    const settings = record(entry, at);
    checkKeys(settings, at, ['module', 'matcher', 'prerendered']);
    const prerendered = settings['prerendered'];
    if (prerendered !== undefined && typeof prerendered !== 'boolean') {
      fail(`${at}.prerendered`, 'must be true or false');
    }
    return {
      module: string(settings['module'], `${at}.module`),
      matcher:
        settings['matcher'] === undefined
          ? undefined
          : normalizeMatcher(settings['matcher'], `${at}.matcher`),
      prerendered,
    };
  });
}

/**
 * Check a configuration as `spark.config.ts` exported it, run its functions
 * and fill in defaults. Errors name the setting at fault.
 */
export async function resolveConfig(exported: unknown): Promise<ResolvedConfig> {
  const config = exported === undefined ? {} : record(exported, 'the default export');
  checkKeys(config, '', [
    'hosts',
    'converters',
    'environment',
    'redirects',
    'rewrites',
    'headers',
    'middleware',
    'kv',
    'fetchCache',
    'images',
    'server',
    'serverHeader',
    'cacheHeader',
    'dev',
    'reactStrictMode',
    'reactCompiler',
    'define',
    'vite',
    'actions',
    'basePath',
    'cacheLife',
    'cacheComponents',
    'prerenderTimeout',
  ]);
  return {
    middleware: middlewareStack(config['middleware']),
    dev: devSettings(config['dev']),
    reactStrictMode: flag(config['reactStrictMode'], 'reactStrictMode', true),
    build: {
      reactCompiler: flag(config['reactCompiler'], 'reactCompiler', false),
      define: definitions(config['define']),
      vite: viteSettings(config['vite']),
      cacheLife: cacheProfiles(config['cacheLife']),
      prerenderTimeout:
        optionalInteger(config['prerenderTimeout'], 'prerenderTimeout', 1, 3600) ?? 50,
    },
    server: {
      hosts: hosts(config['hosts']),
      converters: converters(config['converters']),
      environment: environment(config['environment']),
      redirects: redirects(await resolve(config['redirects'], 'redirects')),
      rewrites: rewrites(await resolve(config['rewrites'], 'rewrites')),
      headers: headerRules(await resolve(config['headers'], 'headers')),
      server: serverSettings(config['server']),
      kv: kvSettings(config['kv']),
      fetchCache: fetchCacheSettings(config['fetchCache']),
      images: imagesSettings(config['images']),
      serverHeader: flag(config['serverHeader'], 'serverHeader', true),
      cacheHeader: flag(config['cacheHeader'], 'cacheHeader', true),
      actions: actionSettings(config['actions']),
      basePath: basePath(config['basePath']),
      cacheComponents: flag(config['cacheComponents'], 'cacheComponents', false),
    },
  };
}
