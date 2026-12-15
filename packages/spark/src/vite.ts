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

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { access, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';

import babel from '@rolldown/plugin-babel';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import rsc from '@vitejs/plugin-rsc';
import { transformHoistInlineDirective, transformWrapExport } from '@vitejs/plugin-rsc/transforms';
import type MagicString from 'magic-string';
import { mergeConfig, runnerImport, type Plugin, type PluginOption } from 'vite';

import { resolveConfig, type ResolvedConfig } from './config.js';
import { devProxy, devRunner } from './dev.js';
import { fonts } from './font-loader.js';
import { imageImports } from './image-imports.js';
import { newReleaseId, publishRelease, RELEASE_VARIABLE, releaseDirectory } from './release.js';
import {
  flattenRoutes,
  routeRegistrySource,
  type RouteEntry,
  type VirtualRouteFile,
} from './routes.js';

export type SparkOptions = {
  /** Spark's configuration file, relative to the project root. */
  configFile?: string;
  /**
   * Where Spark writes everything it generates, relative to the project root.
   * The production build goes to `production/`, the dev server's files to
   * `dev/` and generated types to `types/`, so a running dev server and a
   * production build never touch each other's output.
   */
  buildDirectory?: string;
};

const runtimeDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');

export default function spark(options: SparkOptions = {}): PluginOption[] {
  const rscEntry = path.join(runtimeDirectory, 'entry.rsc.js');
  const buildDirectory = options.buildDirectory ?? '.build';
  const loaded: LoadedConfig = { current: undefined };
  // Read before Vite asks for the plugins: the application's own and the
  // React Compiler's depend on it. Relative to where Spark runs, the project.
  const configFile = path.resolve(options.configFile ?? 'spark.config.ts');
  const ready = loadConfig(configFile).then((config) => {
    loaded.current = config;
    return config;
  });
  // `spark build` names the release and publishes it once the native code is
  // in it too; a plain `vite build` does both itself.
  const assigned = process.env[RELEASE_VARIABLE];
  const release: Release = { id: assigned ?? newReleaseId(), publish: assigned === undefined };
  return [
    rsc({
      entries: {
        rsc: rscEntry,
        ssr: path.join(runtimeDirectory, 'entry.ssr.js'),
        client: path.join(runtimeDirectory, 'entry.browser.js'),
      },
    }),
    configuration(ready, configFile, buildDirectory),
    outputLayout(buildDirectory, release),
    routesModule(loaded, buildDirectory),
    middlewareModule(loaded),
    fonts({ cacheDirectory: path.resolve(buildDirectory, 'cache', 'fonts') }),
    imageImports(buildDirectory),
    serverEnvironment(),
    singleReact(),
    serverOnlyModules(),
    useCache(),
    buildOutput(loaded, buildDirectory, release),
    devRunner({ runtimeDirectory, rscEntry, buildDirectory }),
    devProxy(),
    react(),
    ready.then(async (config): Promise<PluginOption[]> => [
      config.build.reactCompiler ? await reactCompiler(buildDirectory) : null,
      config.build.vite.plugins ?? [],
    ]),
  ];
}

// Entries no build has asked for this long are removed
const COMPILED_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;

type TransformHandler = (
  this: { environment: { name: string; config: { root: string } } },
  code: string,
  id: string,
  meta: unknown,
) => unknown;

function isTransformHook(value: unknown): value is { handler: TransformHandler } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { handler?: unknown }).handler === 'function'
  );
}

/** The version of an installed package, found from its entry point. */
function packageVersion(name: string): string {
  const require = createRequire(import.meta.url);
  for (let directory = path.dirname(require.resolve(name)); ; directory = path.dirname(directory)) {
    const manifest = path.join(directory, 'package.json');
    if (existsSync(manifest)) {
      const read = JSON.parse(readFileSync(manifest, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (read.name === name && typeof read.version === 'string') return read.version;
    }
    if (path.dirname(directory) === directory) throw new Error(`no package.json found for ${name}`);
  }
}

/**
 * The React Compiler, with each result kept on disk: the pass takes most of a
 * client build, and its result depends only on the file, the environment it
 * is built for and the compiler's packages, all of which are in the key.
 */
async function reactCompiler(buildDirectory: string): Promise<Plugin> {
  const plugin = await babel({ presets: [reactCompilerPreset()] });
  const hook = plugin.transform;
  if (!isTransformHook(hook)) throw new Error('the React Compiler plugin has no transform');
  const transform = hook.handler;
  const base = createHash('sha256');
  for (const name of ['@rolldown/plugin-babel', 'babel-plugin-react-compiler', '@babel/core']) {
    base.update(`${name}@${packageVersion(name)}\0`);
  }
  let pruned = false;
  const cached: TransformHandler = async function (code, id, meta) {
    const cache = path.resolve(
      this.environment.config.root,
      buildDirectory,
      'cache',
      'react-compiler',
    );
    if (!pruned) {
      pruned = true;
      await mkdir(cache, { recursive: true });
      const now = Date.now();
      for (const entry of await readdir(cache)) {
        const file = path.join(cache, entry);
        if (now - (await stat(file)).mtimeMs > COMPILED_LIFETIME_MS)
          await rm(file, { force: true });
      }
    }
    const key = base
      .copy()
      .update(this.environment.name)
      .update('\0')
      .update(id)
      .update('\0')
      .update(code)
      .digest('hex');
    const file = path.join(cache, `${key}.json`);
    try {
      const stored = await readFile(file, 'utf8');
      await utimes(file, new Date(), new Date());
      return JSON.parse(stored) as unknown;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const result = await transform.call(this, code, id, meta);
    await writeFile(file, JSON.stringify(result ?? null));
    return result;
  };
  hook.handler = cached;
  // Typed as the bundler's plugin, which Vite's extends with hooks this one
  // does not use; at run time it is a Vite plugin like any other
  return plugin as unknown as Plugin;
}

type LoadedConfig = { current: ResolvedConfig | undefined };

/** What the `spark:config` plugin offers to code holding the Vite server. */
export type SparkConfigApi = { settings: () => ResolvedConfig };

function loadedConfig(loaded: LoadedConfig): ResolvedConfig {
  if (loaded.current === undefined) throw new Error('spark.config has not been loaded yet');
  return loaded.current;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function loadConfig(file: string): Promise<ResolvedConfig> {
  if (!(await exists(file))) return resolveConfig(undefined);
  const { module } = await runnerImport<{ default?: unknown }>(file, {
    configFile: false,
    logLevel: 'silent',
  });
  return resolveConfig(module.default);
}

/** The settings the server applies, as `spark start` reads them. */
function serverConfigSource(config: ResolvedConfig, buildId?: string): string {
  const server = buildId === undefined ? config.server : { ...config.server, buildId };
  return `${JSON.stringify(server, null, 2)}\n`;
}

/**
 * A digest of the browser bundle's files, names and contents. The same code
 * gives the same id, so servers that built it separately agree on it.
 */
async function browserBuildId(directory: string): Promise<string> {
  const files = (await readdir(directory, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${path.relative(directory, file)}\0`);
    hash.update(await readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

// Read before any other Spark plugin needs a setting, and again whenever the
// dev server restarts. The server's half is written beside the output it
// belongs to, so dev and production each read their own.
function configuration(
  ready: Promise<ResolvedConfig>,
  file: string,
  buildDirectory: string,
): Plugin {
  let settings: ResolvedConfig | undefined;
  const current = (): ResolvedConfig => {
    if (settings === undefined) throw new Error('spark.config has not been loaded yet');
    return settings;
  };
  return {
    name: 'spark:config',
    // How `spark dev` reads the settings meant for it
    api: { settings: current } satisfies SparkConfigApi,
    async config() {
      settings = await ready;
      const { deviceSizes, imageSizes, qualities } = settings.server.images;
      // Its plugins are already in place; the rest is merged as Vite settings
      const vite = { ...settings.build.vite };
      delete vite.plugins;
      return mergeConfig(
        {
          // Built files, imported ones and Vite's own modules in development
          // are requested under the base path; the server takes it off.
          base: `${settings.server.basePath}/`,
          // Module aliases come from `paths` in tsconfig.json, as the type checker reads them
          resolve: { tsconfigPaths: true },
          // Spark reports a build itself; gzipping every chunk for a table only
          // `--verbose` shows costs seconds on large applications.
          build: { reportCompressedSize: false },
          define: {
            ...settings.build.define,
            // `<Image>` picks its widths and qualities from what the server allows.
            __SPARK_IMAGES__: JSON.stringify({ deviceSizes, imageSizes, qualities }),
            __SPARK_STRICT_MODE__: JSON.stringify(settings.reactStrictMode),
            __SPARK_BASE_PATH__: JSON.stringify(settings.server.basePath),
            // What `cacheLife()` can name.
            __SPARK_CACHE_LIFE__: JSON.stringify(settings.build.cacheLife),
            // Whether every page is prerendered as a static shell.
            __SPARK_CACHE_COMPONENTS__: JSON.stringify(settings.server.cacheComponents),
            __SPARK_PRERENDER_TIMEOUT__: JSON.stringify(settings.build.prerenderTimeout),
          },
        },
        vite,
      );
    },
    configResolved(config) {
      const refresh = config.plugins.filter((plugin) => plugin.name === 'vite:react-refresh');
      if (refresh.length > 1) {
        throw new Error(
          "React's Vite plugin is in place twice: spark() includes it, so remove react() from the Vite configuration",
        );
      }
    },
    async configureServer(server) {
      await writeIfChanged(
        path.resolve(server.config.root, buildDirectory, 'dev/config.json'),
        serverConfigSource(current()),
      );
      server.watcher.add(file);
      const restart = (changed: string): void => {
        if (changed !== file) return;
        server.config.logger.info('spark.config changed, restarting the dev server');
        server.restart().catch((error: unknown) => {
          server.config.logger.error(`spark: restarting the dev server failed: ${String(error)}`);
        });
      };
      server.watcher.on('change', restart);
      server.watcher.on('add', restart);
      server.watcher.on('unlink', restart);
    },
  };
}

// The Rust server finds the bundle by this layout, so Spark fixes it rather
// than following the usual Vite output settings.
/** Where the build's hashed files go, and the URL path they are served from. */
const BUILT_ASSETS = '.build';

function outputLayout(buildDirectory: string, release: Release): Plugin {
  return {
    name: 'spark:output-layout',
    config(_userConfig, { command }) {
      // Each build is a release of its own; see `release.ts`.
      const production =
        command === 'build'
          ? releaseDirectory(buildDirectory, release.id)
          : path.join(buildDirectory, 'production');
      // Built files are served from `/.build/`, apart from `public/` and its
      // `assets`; server assets are copied there too, so all agree on it.
      const environment = (name: string) => ({
        build: { outDir: path.join(production, name), assetsDir: BUILT_ASSETS },
      });
      // The server's modules are named `.js` whatever the application's
      // package says about modules, which would otherwise decide between
      // `.js` and `.mjs`; the release's own package.json makes them modules.
      const server = (name: string) => ({
        // The server's runtime cannot load installed packages, so every
        // dependency is bundled; Node built-ins and `spark:` modules stay
        // imports, which the runtime provides.
        // Packages' builds for web runtimes rather than for Node: the server
        // runtime has the web platform, not Node's built-ins.
        resolve: {
          noExternal: true as const,
          // Older packages name their web files in the `browser` field
          // instead, including files replaced by nothing on the web.
          mainFields: ['browser', 'module', 'jsnext:main', 'jsnext'],
          conditions: [
            'workerd',
            'worker',
            'edge-light',
            'browser',
            'module',
            'development|production',
          ],
        },
        build: {
          outDir: path.join(production, name),
          assetsDir: BUILT_ASSETS,
          rollupOptions: {
            output: { entryFileNames: '[name].js', chunkFileNames: 'assets/[name]-[hash].js' },
          },
        },
      });
      return {
        build: { outDir: production },
        environments: {
          client: environment('client'),
          ssr: server('ssr'),
          rsc: server('rsc'),
        },
        // A production build running beside the dev server must not count as
        // a source change and throw away the isolates' loaded modules.
        // Cargo's output too: it is large and changes with every native build.
        server: { watch: { ignored: [`**/${buildDirectory}/**`, '**/target/**'] } },
      };
    },
  };
}

// Spark's own entries import React too. When the framework is linked or
// installed beside a different copy, two Reacts would meet in one render and
// every hook would fail, so all of them resolve to the application's copy.
// Spark itself resolves from the application as well: its transforms add
// imports of it to modules wherever they live, outside the project included.
function singleReact(): Plugin {
  return {
    name: 'spark:single-react',
    config() {
      return {
        resolve: { dedupe: ['react', 'react-dom', 'react-server-dom-webpack', '@jaldis/spark'] },
      };
    },
  };
}

const MIDDLEWARE_MODULE = 'virtual:spark/middleware';
const RESOLVED_MIDDLEWARE_MODULE = `\0${MIDDLEWARE_MODULE}`;
const MIDDLEWARE_FILES = ['src/middleware.ts', 'src/middleware.tsx', 'src/middleware.js'];

async function firstExisting(
  root: string,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    const file = path.resolve(root, candidate);
    if (await exists(file)) return file;
  }
  return undefined;
}

/** What to import for a configured module: paths are relative to the project, anything else names a package. */
function specifierOf(root: string, module: string): string {
  return module.startsWith('.') || path.isAbsolute(module) ? path.resolve(root, module) : module;
}

// The global middleware stack: the configured list, or `src/middleware.ts`
// when there is none. Each module is imported statically so the bundle can
// report every matcher to the server when it loads.
function middlewareModule(loaded: LoadedConfig): Plugin {
  let root = process.cwd();
  return {
    name: 'spark:middleware',
    async configResolved(config) {
      root = config.root;
      const configured = loadedConfig(loaded).middleware;
      const file = await firstExisting(root, MIDDLEWARE_FILES);
      const listed = configured?.some((entry) => specifierOf(root, entry.module) === file) === true;
      if (configured !== undefined && file !== undefined && !listed) {
        config.logger.warn(
          `spark: ${path.relative(root, file)} is not loaded because spark.config sets the middleware stack`,
        );
      }
    },
    configureServer(server) {
      const changed = (file: string): void => {
        if (!MIDDLEWARE_FILES.some((candidate) => path.resolve(root, candidate) === file)) return;
        for (const environment of Object.values(server.environments)) {
          const module = environment.moduleGraph.getModuleById(RESOLVED_MIDDLEWARE_MODULE);
          if (module !== undefined) environment.moduleGraph.invalidateModule(module);
        }
      };
      server.watcher.on('add', changed);
      server.watcher.on('unlink', changed);
    },
    resolveId(id) {
      return id === MIDDLEWARE_MODULE ? RESOLVED_MIDDLEWARE_MODULE : undefined;
    },
    async load(id) {
      if (id !== RESOLVED_MIDDLEWARE_MODULE) return undefined;
      const configured = loadedConfig(loaded).middleware;
      let stack: { name: string; specifier: string; matcher: unknown; prerendered: unknown }[];
      if (configured === undefined) {
        const file = await firstExisting(root, MIDDLEWARE_FILES);
        stack =
          file === undefined
            ? []
            : [
                {
                  name: path.relative(root, file),
                  specifier: file,
                  matcher: undefined,
                  prerendered: undefined,
                },
              ];
      } else {
        stack = configured.map((entry) => ({
          name: entry.module,
          specifier: specifierOf(root, entry.module),
          matcher: entry.matcher,
          prerendered: entry.prerendered,
        }));
      }
      const imports = stack.map(
        (entry, index) =>
          `import * as middleware${String(index)} from ${JSON.stringify(entry.specifier)};`,
      );
      const entries = stack.map(
        (entry, index) =>
          `  { name: ${JSON.stringify(entry.name)}, module: middleware${String(index)}, matcher: ${
            entry.matcher === undefined ? 'undefined' : JSON.stringify(entry.matcher)
          }, prerendered: ${entry.prerendered === undefined ? 'undefined' : JSON.stringify(entry.prerendered)} },`,
      );
      return [...imports, `export const entries = [\n${entries.join('\n')}\n];`, ''].join('\n');
    },
  };
}

const ROUTES_MODULE = 'virtual:spark/routes';
const RESOLVED_ROUTES_MODULE = `\0${ROUTES_MODULE}`;

// File conventions of the route tree. Which of these files exist is all the
// bundle has to report; the server builds and checks the tree from the list.
const CONVENTIONS = new Set([
  'page',
  'layout',
  'template',
  'default',
  'loading',
  'error',
  'global-error',
  'not-found',
  'forbidden',
  'unauthorized',
  'route',
  'middleware',
]);
const EXTENSIONS = new Set(['tsx', 'ts', 'jsx', 'js']);

function isHidden(name: string): boolean {
  return name.startsWith('_') || name.startsWith('.') || name === 'node_modules';
}

/** Native files; the server binary compiles them in, so the bundle never imports them. */
const NATIVE_FILES = new Set(['route.rs', 'middleware.rs']);

async function listRouteFiles(directory: string, prefix = ''): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (isHidden(entry.name)) continue;
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listRouteFiles(path.join(directory, entry.name), relative)));
      continue;
    }
    const dot = entry.name.lastIndexOf('.');
    const base = entry.name.slice(0, dot);
    const extension = entry.name.slice(dot + 1);
    if (dot > 0 && CONVENTIONS.has(base) && EXTENSIONS.has(extension)) files.push(relative);
    else if (NATIVE_FILES.has(entry.name)) files.push(relative);
  }
  return files.sort();
}

const ROUTE_MODULE_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx'];

/**
 * The module declaring the application's routes in code, if there is one:
 * `src/routes.ts`, or `src/routes/index.ts` when the declarations are split
 * across the modules of `src/routes`. Its presence replaces `src/app`.
 */
async function routesDeclaration(root: string): Promise<string | undefined> {
  for (const base of ['src/routes', 'src/routes/index']) {
    for (const extension of ROUTE_MODULE_EXTENSIONS) {
      const file = path.join(root, `${base}.${extension}`);
      if (await exists(file)) return file;
    }
  }
  return undefined;
}

/** Routes declared in code, laid out as the files `src/app` would hold. */
async function declaredRouteFiles(
  file: string,
  hostNames: ReadonlySet<string>,
): Promise<VirtualRouteFile[]> {
  const { module } = await runnerImport<{ default?: unknown }>(file, {
    configFile: false,
    logLevel: 'silent',
  });
  if (!Array.isArray(module.default)) {
    throw new Error(
      `${file} must export its routes as the default export, made with defineRoutes()`,
    );
  }
  const base = path.dirname(file);
  const declared = flattenRoutes(
    module.default as RouteEntry[],
    (written) => path.resolve(base, written),
    hostNames,
  );
  const native = declared.find((entry) => entry.module.endsWith('.rs'));
  if (native !== undefined) {
    throw new Error(
      `${file}: ${native.module} is Rust; routes declared in code are JavaScript or TypeScript, and Rust handlers live in src/app`,
    );
  }
  return declared;
}

async function writeIfChanged(file: string, content: string): Promise<void> {
  try {
    if ((await readFile(file, 'utf8')) === content) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
}

function routesModule(loaded: LoadedConfig, buildDirectory: string): Plugin {
  let root = process.cwd();
  let integerConverters = new Set<string>();
  let hostNames = new Set<string>();
  return {
    name: 'spark:routes',
    configResolved(config) {
      const settings = loadedConfig(loaded);
      root = config.root;
      hostNames = new Set(Object.keys(settings.server.hosts));
      integerConverters = new Set(
        Object.entries(settings.server.converters)
          .filter(([, converter]) => converter.type === 'integer')
          .map(([name]) => name),
      );
    },
    configureServer(server) {
      const app = path.join(root, 'src/app') + path.sep;
      const routes = path.join(root, 'src/routes');
      const invalidate = (): void => {
        for (const environment of Object.values(server.environments)) {
          const module = environment.moduleGraph.getModuleById(RESOLVED_ROUTES_MODULE);
          if (module !== undefined) environment.moduleGraph.invalidateModule(module);
        }
      };
      // Files appearing in src/app change its tree; any change to the
      // declarations may change theirs, and adding or removing them switches
      // between the two.
      const declaration = (file: string): boolean =>
        file.startsWith(routes + path.sep) ||
        ROUTE_MODULE_EXTENSIONS.some((extension) => file === `${routes}.${extension}`);
      server.watcher.on('add', (file) => {
        if (file.startsWith(app) || declaration(file)) invalidate();
      });
      server.watcher.on('unlink', (file) => {
        if (file.startsWith(app) || declaration(file)) invalidate();
      });
      server.watcher.on('change', (file) => {
        if (declaration(file)) invalidate();
      });
    },
    resolveId(id) {
      return id === ROUTES_MODULE ? RESOLVED_ROUTES_MODULE : undefined;
    },
    async load(id) {
      if (id !== RESOLVED_ROUTES_MODULE) return undefined;
      const declaration = await routesDeclaration(root);
      let modules: Map<string, string>;
      let native: string[] = [];
      if (declaration === undefined) {
        const app = path.join(root, 'src/app');
        const listed = await listRouteFiles(app);
        native = listed.filter((file) => file.endsWith('.rs'));
        modules = new Map(
          listed
            .filter((file) => !file.endsWith('.rs'))
            .map((file) => [file, path.join(app, file)]),
        );
      } else {
        this.addWatchFile(declaration);
        modules = new Map();
        for (const file of await declaredRouteFiles(declaration, hostNames)) {
          const existing = modules.get(file.path);
          if (existing !== undefined) {
            throw new Error(
              `${file.path} is declared twice in ${declaration}: by ${existing} and by ${file.module}`,
            );
          }
          modules.set(file.path, file.module);
        }
      }
      const files = [...modules.keys()].sort();
      // Native routes are part of the tree the application links to.
      await writeIfChanged(
        path.resolve(root, buildDirectory, 'types/routes.d.ts'),
        routeRegistrySource([...files, ...native].sort(), integerConverters, hostNames.size > 0),
      );
      const entries = files.map(
        (file) => `  ${JSON.stringify(file)}: () => import(${JSON.stringify(modules.get(file))}),`,
      );
      return [
        `export const files = ${JSON.stringify(files)};`,
        `export const hosts = ${JSON.stringify(loadedConfig(loaded).server.hosts)};`,
        `export const modules = {\n${entries.join('\n')}\n};`,
        '',
      ].join('\n');
    },
  };
}

// The server bundles run in Spark's web-standard runtime, which has no
// `process`; React's development checks are settled at build time instead.
function serverEnvironment(): Plugin {
  return {
    name: 'spark:server-environment',
    configEnvironment(name, _config, environment) {
      if (name === 'client') return undefined;
      const mode = environment.mode === 'production' ? 'production' : 'development';
      return { define: { 'process.env.NODE_ENV': JSON.stringify(mode) } };
    },
  };
}

// `spark:` modules are provided by the server's runtime from its Rust
// plugins, so bundling leaves them alone. The browser has no such modules:
// importing one from client code is a mistake to stop at build time.
function serverOnlyModules(): Plugin {
  return {
    name: 'spark:server-only-modules',
    resolveId(id, importer, options) {
      if (!id.startsWith('spark:')) return undefined;
      // The optimizer's crawl for the client starts at the route files, so it
      // also passes through server code that uses them; that code is not
      // bundled for the browser, so only a real import from client code is
      // refused. Vite passes `scan` to plugins without declaring it.
      const scanning = 'scan' in options && options.scan === true;
      if (this.environment.name === 'client' && !scanning) {
        this.error(
          `'${id}' runs Rust on the server and cannot be imported from client code` +
            (importer === undefined ? '' : ` (imported by ${importer})`),
        );
      }
      return { id, external: true };
    },
  };
}

const CACHE_DIRECTIVE = /^use cache(?:: (.+))?$/;
const CACHE_RUNTIME = '@jaldis/spark/runtime/use-cache';

/** The kind of cache a `'use cache'` directive names. */
function cacheKind(directive: string, where: string): 'default' | 'remote' | 'private' {
  const variant = CACHE_DIRECTIVE.exec(directive)?.[1];
  if (variant === undefined) return 'default';
  if (variant === 'remote' || variant === 'private') return variant;
  throw new Error(
    `'${directive}' in ${where} is not a cache Spark knows: use 'use cache', 'use cache: remote' or 'use cache: private'`,
  );
}

type Program = Parameters<typeof transformWrapExport>[1];

/** The `'use cache'` directive a module opens with, if any. */
function moduleCacheDirective(program: Program): string | undefined {
  for (const statement of program.body) {
    if (statement.type !== 'ExpressionStatement' || !('directive' in statement)) break;
    const directive = statement.directive;
    if (typeof directive === 'string' && CACHE_DIRECTIVE.test(directive)) return directive;
  }
  return undefined;
}

// `'use cache'` functions keep their results in the server's data cache.
// Each is wrapped in `cacheFunction`, under an id made of its module, the
// module's code (so changed code does not reuse old results) and its name.
// Values an inline one uses from around it become arguments, and with them
// part of what its result is kept by.
function useCache(): Plugin {
  let root = '';
  return {
    name: 'spark:use-cache',
    configResolved(config) {
      root = config.root;
    },
    transform(code, id) {
      if (!code.includes('use cache') || id.includes('/node_modules/') || id.startsWith('\0')) {
        return undefined;
      }
      if (!/(['"])use cache(?:: [^'"]+)?\1/.test(code)) return undefined;
      const program = this.parse(code);
      const fileDirective = moduleCacheDirective(program);
      const where = path.relative(root, id.split('?')[0] ?? id);
      if (this.environment.name !== 'rsc') {
        // Only a module that opens with the directive is certain to be one;
        // the text alone may sit in a string or a comment.
        if (fileDirective === undefined) return undefined;
        this.error(
          `${where} uses 'use cache', which runs on the server, but is part of client code; move the cached function to a server module`,
        );
      }
      const moduleId = createHash('sha256').update(`${where}\0${code}`).digest('hex').slice(0, 16);
      const wrap = (value: string, name: string, kind: string): string =>
        `__spark_cached(${JSON.stringify(`${where}#${name}#${moduleId}`)}, ${JSON.stringify(kind)}, ${value})`;
      let output: MagicString;
      if (fileDirective !== undefined) {
        const kind = cacheKind(fileDirective, where);
        output = transformWrapExport(code, program, {
          rejectNonAsyncFunction: true,
          filter: (name, meta) => {
            const node = meta.valueNode;
            const isFunction =
              node !== undefined &&
              (node.type === 'FunctionDeclaration' ||
                node.type === 'FunctionExpression' ||
                node.type === 'ArrowFunctionExpression');
            if (!isFunction && node !== undefined) {
              this.error(
                `${where} is a '${fileDirective}' module, so it may only export async functions; ${name} is not one`,
              );
            }
            return true;
          },
          runtime: (value, name) => wrap(value, name, kind),
        }).output;
      } else {
        const hoisted = transformHoistInlineDirective(code, program, {
          directive: CACHE_DIRECTIVE,
          rejectNonAsyncFunction: true,
          noExport: true,
          hoistRuntime: true,
          runtime: (value, name, meta) =>
            wrap(value, name, cacheKind(meta.directiveMatch[0], where)),
        });
        if (hoisted.names.length === 0) return undefined;
        output = hoisted.output;
      }
      output.prepend(`import { cachedFunction as __spark_cached } from '${CACHE_RUNTIME}';\n`);
      return { code: output.toString(), map: output.generateMap({ hires: 'boundary' }) };
    },
  };
}

// The server sends these instead of compressing the same files on every
// request; the extensions are the text formats it would compress.
const PRECOMPRESSED_EXTENSIONS = new Set([
  '.css',
  '.html',
  '.js',
  '.json',
  '.map',
  '.mjs',
  '.svg',
  '.txt',
  '.wasm',
  '.webmanifest',
  '.xml',
]);
const PRECOMPRESS_MINIMUM = 1024;
const compressBrotli = promisify(brotliCompress);
const compressGzip = promisify(gzip);

/** The variants of a file, each written only when smaller than the file. */
const VARIANTS = [
  [
    'br',
    (content: Buffer) =>
      compressBrotli(content, {
        params: {
          [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY,
          [zlib.BROTLI_PARAM_SIZE_HINT]: content.length,
        },
      }),
  ],
  ['gz', (content: Buffer) => compressGzip(content, { level: zlib.Z_BEST_COMPRESSION })],
] as const;

/**
 * Write `.br` and `.gz` beside the text files of `directory`. Compressing at
 * the highest levels is slow, and most files are the same from one build to
 * the next, so each result is kept in `cache` under a hash of the content and
 * reused; entries no file needs any more are removed afterwards.
 */
async function precompress(directory: string, cache: string): Promise<void> {
  await mkdir(cache, { recursive: true });
  const files = (await readdir(directory, { withFileTypes: true, recursive: true }))
    .filter((entry) => entry.isFile() && PRECOMPRESSED_EXTENSIONS.has(path.extname(entry.name)))
    .map((entry) => path.join(entry.parentPath, entry.name));
  const used = new Set<string>();

  const one = async (file: string): Promise<void> => {
    const content = await readFile(file);
    if (content.length < PRECOMPRESS_MINIMUM) return;
    const hash = createHash('sha256').update(content).digest('hex');
    for (const [extension, compress] of VARIANTS) {
      // An empty entry records that compressing did not make the file smaller
      const cached = path.join(cache, `${hash}.${extension}`);
      used.add(path.basename(cached));
      let compressed: Buffer;
      try {
        compressed = await readFile(cached);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const fresh = await compress(content);
        compressed = fresh.length < content.length ? fresh : Buffer.alloc(0);
        await writeFile(cached, compressed);
      }
      if (compressed.length > 0) await writeFile(`${file}.${extension}`, compressed);
    }
  };

  // zlib works on its own threads; a few files at a time keep them busy
  const queue = [...files];
  const worker = async (): Promise<void> => {
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) await one(file);
  };
  await Promise.all(Array.from({ length: Math.max(availableParallelism(), 2) }, worker));

  for (const entry of await readdir(cache)) {
    if (!used.has(entry)) await rm(path.join(cache, entry), { force: true });
  }
}

const STATIC_ERROR_STATUSES = [500, 503];

// Pages the server sends when the JavaScript runtime cannot answer at all are
// rendered once at build time from the finished server bundle.
type Release = { id: string; publish: boolean };

function buildOutput(loaded: LoadedConfig, buildDirectory: string, release: Release): Plugin {
  return {
    name: 'spark:build-output',
    apply: 'build',
    buildApp: {
      // After the RSC plugin has built every environment and its manifests.
      order: 'post',
      async handler(builder) {
        const rscDirectory = builder.environments['rsc']?.config.build.outDir;
        if (rscDirectory === undefined) throw new Error('the build has no rsc environment');
        const outputDirectory = path.dirname(path.resolve(builder.config.root, rscDirectory));
        // Before the browser files gain compressed copies, which would
        // only follow their content.
        const buildId = await browserBuildId(path.join(outputDirectory, 'client'));
        await writeFile(
          path.join(outputDirectory, 'config.json'),
          serverConfigSource(loadedConfig(loaded), buildId),
        );
        // Node reads the server's `.js` modules as ES modules only when the
        // nearest package.json says so, and the application's may not.
        await writeFile(path.join(outputDirectory, 'package.json'), '{ "type": "module" }\n');
        await precompress(
          path.join(outputDirectory, 'client'),
          path.resolve(builder.config.root, buildDirectory, 'cache', 'precompressed'),
        );
        const entry = path.join(outputDirectory, 'rsc/index.js');
        const bundle = (await import(pathToFileURL(entry).href)) as {
          renderStaticError?: (status: number, tree?: string) => Promise<string>;
          routeFiles?: string[];
        };
        // `spark routes` reads the tree without starting the application.
        await writeFile(
          path.join(outputDirectory, 'routes.json'),
          `${JSON.stringify(bundle.routeFiles ?? [], null, 2)}\n`,
        );
        const { renderStaticError } = bundle;
        if (renderStaticError !== undefined) {
          // Each host's tree has its own global-error, and with it its own pages.
          const configured = Object.keys(loadedConfig(loaded).server.hosts);
          const trees = configured.length === 0 ? [''] : [...configured, 'default'];
          for (const tree of trees) {
            const directory = path.join(outputDirectory, 'errors', tree);
            await mkdir(directory, { recursive: true });
            for (const status of STATIC_ERROR_STATUSES) {
              await writeFile(
                path.join(directory, `${String(status)}.html`),
                await renderStaticError(status, tree),
              );
            }
          }
        }
        if (release.publish) {
          await publishRelease(path.resolve(builder.config.root, buildDirectory), release.id);
        }
      },
    },
  };
}
