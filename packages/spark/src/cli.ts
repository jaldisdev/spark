#!/usr/bin/env node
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

// The `spark` command applications run. Building goes through Vite and, for
// applications with native code, Cargo; serving is the Rust server's job, so
// `start` and anything else not handled here goes to the server binary.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { access, copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { connect, createServer as createNetServer, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { styleText } from 'node:util';

import { createBuilder, createServer, loadEnv, type Logger, type ViteDevServer } from 'vite';

import { DEV_BACKEND_VARIABLE, DEV_TOKEN_VARIABLE } from './dev.js';
import { newReleaseId, publishRelease, RELEASE_VARIABLE, releaseDirectory } from './release.js';
import { COLOUR_CODE, duration, Progress, type Step } from './terminal.js';
import type { SparkConfigApi } from './vite.js';

const USAGE = `Usage: spark <command> [options]

Commands:
  dev      Develop: Vite on --port (default 3000) in front of the Spark server,
           which restarts when routes or native code change.
  build    Build the application into .build/production. With a Cargo.toml,
           its native code is compiled into the server binary as well.
           --verbose prints everything the tools print along the way.
  start    Serve the production build (see spark start --help).
  rules    Apply spark.config's rules to a request (used by spark/testing).
  types    Write declarations for the modules native code provides.
`;

/** Where an application's own server binary is, in a release. */
const APPLICATION_SERVER = 'server';

class CommandFailed extends Error {
  override name = 'CommandFailed';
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

/**
 * Run a command and resolve with its output if asked. Within a `step`, what it
 * prints belongs to the step, and each line of it is handed to `onLine`;
 * otherwise the terminal is attached.
 */
function run(
  command: string,
  arguments_: readonly string[],
  options: {
    cwd: string;
    capture?: boolean;
    env?: Record<string, string>;
    step?: Step;
    onLine?: (line: string) => void;
  },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const step = options.step;
    const piped = step === undefined ? 'inherit' : 'pipe';
    const child = spawn(command, arguments_, {
      cwd: options.cwd,
      env: options.env === undefined ? process.env : { ...process.env, ...options.env },
      stdio: ['inherit', options.capture === true ? 'pipe' : piped, piped],
    });
    const output: Buffer[] = [];
    const forward = (chunk: Buffer): void => {
      if (step === undefined) return;
      const text = chunk.toString('utf8');
      step.record(text);
      if (options.onLine !== undefined)
        for (const line of text.split(/\r?\n|\r/)) options.onLine(line);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (options.capture === true) output.push(chunk);
      else forward(chunk);
    });
    child.stderr?.on('data', forward);
    child.on('error', (error) => {
      reject(new CommandFailed(`${command} could not be started`, { cause: error }));
    });
    child.on('close', (code, signal) => {
      if (code === 0) resolve(Buffer.concat(output).toString('utf8'));
      else {
        const how = signal === null ? `exit code ${String(code)}` : `signal ${signal}`;
        reject(new CommandFailed(`${command} ${arguments_.join(' ')} failed with ${how}`));
      }
    });
  });
}

/** Output lines of the server the build lists as warnings, after this prefix. */
const BUILD_WARNING = 'spark: warning: ';

// The paths under `src` that decide which native files the build script
// registers; it watches those that exist, and this variable tells Cargo when
// one appears or goes.
const WATCHED_SOURCES = [
  'app',
  'routes.ts',
  'routes.tsx',
  'routes.js',
  'routes.jsx',
  'routes/index.ts',
  'routes/index.tsx',
  'routes/index.js',
  'routes/index.jsx',
  'commands',
  'middleware.rs',
];

/** Build the native code with Cargo, naming the crate being compiled as the step's detail. */
async function cargoBuild(root: string, profile: 'release' | 'debug', step: Step): Promise<void> {
  const present: string[] = [];
  for (const source of WATCHED_SOURCES) {
    if (await exists(path.join(root, 'src', source))) present.push(source);
  }
  await run('cargo', profile === 'release' ? ['build', '--release'] : ['build'], {
    cwd: root,
    env: {
      SPARK_SOURCE_LAYOUT: present.join(','),
      // The output is shown later if at all, so it keeps its colours but not
      // Cargo's progress bar, which only makes sense on a live terminal.
      CARGO_TERM_COLOR: process.stdout.isTTY ? 'always' : 'never',
      CARGO_TERM_PROGRESS_WHEN: 'never',
    },
    step,
    onLine: (line) => {
      const compiling = /^\s*Compiling\s+(\S+)/.exec(line.replace(COLOUR_CODE, ''));
      if (compiling?.[1] !== undefined) step.detail(compiling[1]);
    },
  });
}

/**
 * The binary of the application's native code: the one binary target of the
 * package in `Cargo.toml`, as Cargo will name it.
 */
async function nativeBinary(root: string, profile: 'release' | 'debug'): Promise<string> {
  const metadata = JSON.parse(
    await run('cargo', ['metadata', '--format-version', '1', '--no-deps'], {
      cwd: root,
      capture: true,
    }),
  ) as {
    target_directory: string;
    packages: { manifest_path: string; targets: { name: string; kind: string[] }[] }[];
  };
  const manifest = path.join(root, 'Cargo.toml');
  const own = metadata.packages.find((candidate) => candidate.manifest_path === manifest);
  const binaries = own?.targets.filter((target) => target.kind.includes('bin')) ?? [];
  const binary = binaries[0];
  if (binary === undefined || binaries.length > 1) {
    throw new CommandFailed(
      `${manifest} must define exactly one binary, the server (found ${String(binaries.length)})`,
    );
  }
  return path.join(metadata.target_directory, profile, binary.name);
}

/**
 * The server binary to run: the application's own when it has native code,
 * otherwise the prebuilt one.
 */
async function serverBinary(root: string): Promise<string> {
  const own = path.join(root, '.build/production', APPLICATION_SERVER);
  if (await exists(own)) return own;
  const other = await configuredOrPrebuiltBinary();
  if (other !== undefined) return other;
  throw new CommandFailed(
    `no Spark server binary was found: there is no prebuilt one for ${platformName()}, so build the application with a Cargo.toml (see docs/native.md), or point SPARK_BINARY at a spark binary`,
  );
}

/** `$SPARK_BINARY`, or else the prebuilt binary for this platform, if installed. */
async function configuredOrPrebuiltBinary(): Promise<string | undefined> {
  const configured = process.env['SPARK_BINARY'];
  if (configured !== undefined) return configured;
  const prebuilt = prebuiltBinary();
  return prebuilt !== undefined && (await exists(prebuilt)) ? prebuilt : undefined;
}

/** This machine as the prebuilt binary packages name platforms. */
function platformName(): string {
  // Only glibc builds are published for Linux.
  const suffix = process.platform === 'linux' ? '-gnu' : '';
  return `${process.platform}-${process.arch}${suffix}`;
}

/** The binary of `@jaldis/spark-<platform>`, which npm installs only on that platform. */
function prebuiltBinary(): string | undefined {
  const name = `@jaldis/spark-${platformName()}`;
  try {
    const manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
    return path.join(path.dirname(manifest), 'bin', 'spark');
  } catch (error) {
    // Not installed: this platform has no prebuilt binary.
    if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') return undefined;
    throw error;
  }
}

const VITE_CONFIG_FILES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(
  (extension) => `vite.config.${extension}`,
);

/**
 * How Vite finds the configuration: the application's own `vite.config.*`, or
 * else Spark's, which needs nothing but `spark.config.ts`. Spark's is loaded
 * natively: bundled into a temporary file, its paths into this package would
 * point nowhere.
 */
function viteConfig(root: string): { configFile: string; configLoader?: 'native' } {
  const own = VITE_CONFIG_FILES.find((file) => existsSync(path.join(root, file)));
  if (own !== undefined) return { configFile: path.join(root, own) };
  return {
    configFile: fileURLToPath(new URL('./default-vite-config.js', import.meta.url)),
    configLoader: 'native',
  };
}

/** This package's version, for the CLI's heading. */
async function version(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : 'unknown';
}

/** Vite's messages as part of a step: its file listing is kept, its warnings listed. */
function stepLogger(step: Step): Logger {
  const warnedOnce = new Set<string>();
  const logger: Logger = {
    hasWarned: false,
    info: (message) => {
      step.record(`${message}\n`);
    },
    warn: (message) => {
      logger.hasWarned = true;
      step.warn(message);
    },
    warnOnce: (message) => {
      if (warnedOnce.has(message)) return;
      warnedOnce.add(message);
      logger.warn(message);
    },
    error: (message) => {
      step.record(`${message}\n`);
    },
    clearScreen: () => {},
    hasErrorLogged: () => false,
  };
  return logger;
}

/** A route as `spark routes --json` lists it. */
type ListedRoute = { host: string; url: string; kind: string; file: string; rust: boolean };

/** A page the build prerendered, as its manifest records it. */
type PrerenderedPage = { path: string; host?: string };

function isListedRoute(value: unknown): value is ListedRoute {
  if (typeof value !== 'object' || value === null) return false;
  const route = value as Record<string, unknown>;
  return (
    typeof route['host'] === 'string' &&
    typeof route['url'] === 'string' &&
    typeof route['kind'] === 'string' &&
    typeof route['file'] === 'string' &&
    typeof route['rust'] === 'boolean'
  );
}

/** The pages a release has prerendered; none when it has no manifest. */
async function prerenderedPages(release: string): Promise<PrerenderedPage[]> {
  let text: string;
  try {
    text = await readFile(path.join(release, 'prerendered/manifest.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const listed = JSON.parse(text) as unknown;
  if (!Array.isArray(listed)) return [];
  return listed.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { path: page, host } = entry as Record<string, unknown>;
    if (typeof page !== 'string') return [];
    return [typeof host === 'string' ? { path: page, host } : { path: page }];
  });
}

/** Whether the URL pattern `pattern` (`/blog/[slug]`, `/docs/[...rest]`) covers `page`. */
function covers(pattern: string, page: string): boolean {
  const segments = pattern.split('/').filter((segment) => segment !== '');
  const expression = segments
    .map((segment) => {
      if (/^\[\[\.\.\..+\]\]$/.test(segment)) return '(?:/.*)?';
      if (/^\[\.\.\..+\]$/.test(segment)) return '/.+';
      if (/^\[.+\]$/.test(segment)) return '/[^/]+';
      return `/${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
    })
    .join('');
  return new RegExp(`^${expression === '' ? '/' : expression}$`).test(page === '' ? '/' : page);
}

/**
 * The release's routes, by host, each marked by how it is served: prerendered
 * as it is, prerendered for some of its parameters, or rendered on demand.
 */
function printRoutes(
  progress: Progress,
  globalMiddleware: string | undefined,
  routes: readonly ListedRoute[],
  pages: readonly PrerenderedPage[],
): void {
  // An intercepting route answers a URL a page of its own is listed for.
  const served = routes.filter(
    (route) => route.kind !== 'middleware' && route.kind !== 'intercepting',
  );
  const hosts = [...new Set(served.map((route) => route.host))];
  const marks = { prerendered: false, someParameters: false, onDemand: false };
  for (const host of hosts) {
    // A parallel route answers the same URL as the page beside it: listed once
    const own = served.filter(
      (route, index) =>
        route.host === host &&
        served.findIndex(
          (other) => other.host === host && other.url === route.url && other.kind === route.kind,
        ) === index,
    );
    const forHost = pages.filter(
      (page) => (page.host ?? '*') === host || host.split(',').includes(page.host ?? ''),
    );
    progress.line(
      progress.style('bold', host === '*' || hosts.length === 1 ? 'Route' : `Route (${host})`),
    );
    own.forEach((route, index) => {
      const covered = forHost.filter((page) => covers(route.url, page.path));
      const exact = covered.some((page) => page.path === route.url);
      let mark: string;
      if (route.kind === 'page' && exact) {
        mark = '○';
        marks.prerendered = true;
      } else if (route.kind === 'page' && covered.length > 0) {
        mark = '●';
        marks.someParameters = true;
      } else {
        mark = 'ƒ';
        marks.onDemand = true;
      }
      const branch =
        own.length === 1 ? '─' : index === 0 ? '┌' : index === own.length - 1 ? '└' : '├';
      const notes = [route.kind === 'route' ? 'route handler' : '', route.rust ? 'Rust' : '']
        .filter(Boolean)
        .join(', ');
      progress.line(
        `${progress.style('dim', branch)} ${mark} ${route.url}${notes === '' ? '' : progress.style('dim', ` (${notes})`)}`,
      );
    });
    progress.line();
  }
  const middleware = [
    ...(globalMiddleware === undefined ? [] : [globalMiddleware]),
    ...routes.filter((route) => route.kind === 'middleware').map((route) => route.file),
  ];
  if (middleware.length > 0) {
    progress.line(`ƒ Middleware ${progress.style('dim', `(${middleware.join(', ')})`)}`);
    progress.line();
  }
  const legend: [boolean, string, string][] = [
    [marks.prerendered, '○', 'prerendered at build time'],
    [marks.someParameters, '●', 'prerendered for some of its parameters, the rest on demand'],
    [marks.onDemand || middleware.length > 0, 'ƒ', 'rendered on demand'],
  ];
  for (const [shown, mark, meaning] of legend) {
    if (shown) progress.line(`${mark}  ${progress.style('dim', meaning)}`);
  }
}

async function build(root: string, verbose: boolean): Promise<void> {
  const progress = new Progress({ verbose });
  progress.heading(await version(), 'build');
  environmentFacts(progress, root, 'production');
  progress.line();
  const started = performance.now();
  // The release is published only when everything is in it, so a server
  // starting meanwhile never finds a release without its binary.
  const id = newReleaseId();
  process.env[RELEASE_VARIABLE] = id;
  const buildDirectory = path.join(root, '.build');
  const release = releaseDirectory(buildDirectory, id);
  const native = await exists(path.join(root, 'Cargo.toml'));
  const ownServer = path.join(release, APPLICATION_SERVER);
  // The application's own binary once compiled, else one named by hand
  const checker = native ? ownServer : await configuredOrPrebuiltBinary();
  progress.begin([
    'Bundling the application',
    ...(native ? ['Compiling the native code'] : []),
    'Checking the routes',
    'Prerendering pages',
  ]);
  try {
    await progress.step('Bundling the application', async (step) => {
      const builder = await createBuilder({
        root,
        ...viteConfig(root),
        customLogger: stepLogger(step),
        // Below `warn`, the bundler's own reporter writes its progress to the
        // terminal from native code, past any capture, through the step list.
        logLevel: verbose ? 'info' : 'warn',
      });
      await builder.buildApp();
    });
    if (native) {
      await progress.step('Compiling the native code', async (step) => {
        await cargoBuild(root, 'release', step);
        step.detail('');
        const target = path.join(release, APPLICATION_SERVER);
        await mkdir(path.dirname(target), { recursive: true });
        await copyFile(await nativeBinary(root, 'release'), target);
        await run(target, ['types', '--out', path.join(root, '.build/types/native.d.ts')], {
          cwd: root,
          step,
        });
      });
    }
    // A tree the server would refuse never becomes the current release.
    if (checker === undefined) {
      const reason = `no server binary for ${platformName()} (set SPARK_BINARY)`;
      progress.skip('Checking the routes', reason);
      progress.skip('Prerendering pages', reason);
    } else {
      await progress.step('Checking the routes', async (step) => {
        await run(checker, ['routes', '--check', '--directory', release], { cwd: root, step });
      });
      // Pages with `export const prerender = true`, rendered by the release's
      // own server so they come out exactly as it would render them.
      await progress.step(
        'Prerendering pages',
        async (step) => {
          await run(checker, ['prerender', '--directory', release], {
            cwd: root,
            step,
            // What rendering found worth saying, such as a shell that is empty
            onLine(line) {
              if (line.startsWith(BUILD_WARNING)) step.warn(line.slice(BUILD_WARNING.length));
            },
          });
          return (await prerenderedPages(release)).length;
        },
        (count) => (count === 0 ? 'none' : `${String(count)} page${count === 1 ? '' : 's'}`),
      );
    }
  } catch (error) {
    progress.end();
    await rm(release, { recursive: true, force: true });
    throw error;
  }
  progress.end();
  await publishRelease(buildDirectory, id);

  progress.line();
  if (checker !== undefined) {
    const listed = JSON.parse(
      await run(checker, ['routes', '--json', '--directory', release], {
        cwd: root,
        capture: true,
      }),
    ) as unknown;
    const routes = Array.isArray(listed) ? listed.filter(isListedRoute) : [];
    const global = ['ts', 'tsx', 'js', 'rs']
      .map((extension) => `src/middleware.${extension}`)
      .find((file) => existsSync(path.join(root, file)));
    printRoutes(progress, global, routes, await prerenderedPages(release));
    progress.line();
  }
  progress.line(
    `${progress.style('dim', 'Release')} ${id} ${progress.style('dim', '→ .build/production')}`,
  );
  progress.line(
    `${progress.style('green', '✓')} Built in ${duration(performance.now() - started)}`,
  );
}

/** The paths `dev.restartOn` names in `spark.config.ts`, made absolute. */
function restartTargets(vite: ViteDevServer, root: string): string[] {
  const api: unknown = vite.config.plugins.find((plugin) => plugin.name === 'spark:config')?.api;
  if (!isSparkConfigApi(api)) return [];
  return api.settings().dev.restartOn.map((entry) => path.resolve(root, entry));
}

function isSparkConfigApi(value: unknown): value is SparkConfigApi {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { settings?: unknown }).settings === 'function'
  );
}

/** Resolve once something accepts connections on `port`, or after 15 s. */
async function accepting(port: number, host = '127.0.0.1'): Promise<boolean> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        resolve(false);
      });
    });
    if (open) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** A port nothing listens on yet, for the server behind Vite. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new CommandFailed('no free port could be found'));
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

function portOption(arguments_: readonly string[]): number {
  const index = arguments_.indexOf('--port');
  if (index === -1) return 3000;
  const port = Number(arguments_[index + 1]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CommandFailed('--port needs a port number');
  }
  return port;
}

/**
 * Files whose appearance or disappearance changes the route tree: convention
 * files in `src/app`, the global middleware, and the modules declaring routes
 * in code, whose arrival or departure switches between the two.
 */
function changesRouteTree(file: string, root: string): boolean {
  const relative = path.relative(root, file).split(path.sep).join('/');
  return (
    /^src\/app\/(.+\/)?(page|layout|template|default|loading|error|global-error|not-found|forbidden|unauthorized|route|middleware)\.(tsx|ts|jsx|js|rs)$/.test(
      relative,
    ) ||
    /^src\/middleware\.(ts|tsx|js|rs)$/.test(relative) ||
    /^src\/routes(\/index)?\.(ts|tsx|js|jsx)$/.test(relative)
  );
}

async function dev(root: string, arguments_: readonly string[]): Promise<void> {
  const progress = new Progress();
  progress.heading(await version(), 'dev');
  const started = performance.now();
  const native = await exists(path.join(root, 'Cargo.toml'));
  const backendPort = await freePort();
  process.env[DEV_BACKEND_VARIABLE] = `http://127.0.0.1:${String(backendPort)}`;
  process.env[DEV_TOKEN_VARIABLE] = randomBytes(32).toString('hex');

  const compile = async (): Promise<string> => {
    progress.begin(['Compiling the native code']);
    try {
      return await progress.step('Compiling the native code', async (step) => {
        await cargoBuild(root, 'debug', step);
        step.detail('');
        const binary = await nativeBinary(root, 'debug');
        await run(binary, ['types', '--out', path.join(root, '.build/types/native.d.ts')], {
          cwd: root,
          step,
        });
        return binary;
      });
    } finally {
      progress.end();
    }
  };
  const vite = await createServer({
    root,
    ...viteConfig(root),
    // What Spark prints stays on screen
    clearScreen: false,
    server: { port: portOption(arguments_), strictPort: true },
  });
  await vite.listen();
  const withoutSlash = (url: string): string => url.replace(/\/$/, '');
  progress.fact('Local', withoutSlash(vite.resolvedUrls?.local[0] ?? viteOrigin(vite)));
  const network = vite.resolvedUrls?.network[0];
  if (network !== undefined) progress.fact('Network', withoutSlash(network));
  environmentFacts(progress, root, 'development');
  progress.line();

  let binary = native ? await compile() : await serverBinary(root);

  let server: ChildProcess | undefined;
  const stop = (): Promise<void> =>
    new Promise((resolve) => {
      const running = server;
      server = undefined;
      if (running === undefined || running.exitCode !== null) {
        resolve();
        return;
      }
      running.once('exit', () => {
        resolve();
      });
      running.kill('SIGTERM');
    });
  const start = async (): Promise<void> => {
    await stop();
    server = spawn(binary, ['dev', '--host', '127.0.0.1', '--port', String(backendPort)], {
      cwd: root,
      stdio: 'inherit',
      // The server takes the application's images from Vite, which serves them.
      env: {
        ...process.env,
        SPARK_DEV_ORIGIN: viteOrigin(vite),
        // Its startup and request housekeeping is noise while developing;
        // warnings and errors still show. RUST_LOG set by hand wins.
        RUST_LOG: process.env['RUST_LOG'] ?? 'warn',
      },
    });
  };

  // One restart for a burst of changes, never two at once.
  let pending: NodeJS.Timeout | undefined;
  let restarting = Promise.resolve();
  let recompile = false;
  let reloadPages = false;
  // `reason` is undefined for restarts nobody needs to hear about. Pages
  // reload afterwards when what changed is data they show.
  const restart = (reason: string | undefined, compileFirst = false, reloadAfter = false): void => {
    recompile ||= compileFirst;
    reloadPages ||= reloadAfter;
    clearTimeout(pending);
    pending = setTimeout(() => {
      const compileNow = recompile;
      const reloadNow = reloadPages;
      recompile = false;
      reloadPages = false;
      restarting = restarting.then(async () => {
        try {
          if (compileNow) binary = await compile();
          if (reason !== undefined) {
            progress.line(`${progress.style('cyan', '↻')} ${reason}, restarting the server`);
          }
          await start();
          if (reloadNow) {
            await accepting(backendPort);
            vite.ws.send({ type: 'full-reload' });
          }
        } catch (error) {
          // The old server keeps running until the code compiles again.
          const message = error instanceof Error ? error.message : String(error);
          progress.line(`${progress.style('red', '✗')} ${message}`);
        }
      });
    }, 100);
  };

  // A restart of Vite closes its watcher and puts a new one in its place, on
  // the same server object, with the settings `spark.config` has now.
  const watchSources = (watcher: ViteDevServer['watcher']): void => {
    const changed = (file: string): void => {
      if (changesRouteTree(file, root)) restart('The route tree changed');
    };
    watcher.on('add', changed);
    watcher.on('unlink', changed);
    // Routes declared in code may change with any edit to their modules.
    const declarations = path.join(root, 'src/routes');
    watcher.on('change', (file) => {
      const declaring =
        file.startsWith(declarations + path.sep) ||
        (path.dirname(file) === path.dirname(declarations) &&
          /^routes\.[jt]sx?$/.test(path.basename(file)));
      if (declaring) restart('The route declarations changed');
    });
    if (native) {
      watcher.add([path.join(root, 'Cargo.toml')]);
      watcher.on('change', (file) => {
        if (file.endsWith('.rs') || path.basename(file) === 'Cargo.toml') {
          restart(`${path.relative(root, file)} changed`, true);
        }
      });
    }
    // Files the server reads when it starts, listed in `dev.restartOn`
    const restartOn = restartTargets(vite, root);
    if (restartOn.length > 0) {
      watcher.add(restartOn);
      const restartFor = (file: string): void => {
        const named = restartOn.some(
          (entry) => file === entry || file.startsWith(entry + path.sep),
        );
        if (named) restart(`${path.relative(root, file)} changed`, false, true);
      };
      watcher.on('change', restartFor);
      watcher.on('add', restartFor);
      watcher.on('unlink', restartFor);
    }
  };
  let watched = vite.watcher;
  watchSources(watched);

  // The dev runner is rewritten whenever Vite (re)starts.
  const runnerDirectory = path.join(root, '.build/dev');
  await mkdir(runnerDirectory, { recursive: true });
  const runnerWatcher = watch(runnerDirectory, (_event, name) => {
    if (name !== 'ready') return;
    // Vite writes it on every start, so this is routine rather than news.
    // After a restart of Vite, which `spark.config` changing causes, pages
    // reload once the server has the new settings: the browser reloaded by
    // itself as soon as Vite was back, while the old server still answered.
    const viteRestarted = vite.watcher !== watched;
    if (viteRestarted) {
      watched = vite.watcher;
      watchSources(watched);
    }
    restart(undefined, false, viteRestarted);
  });

  await start();
  progress.line(
    `${progress.style('green', '✓')} Ready in ${duration(performance.now() - started)}`,
  );

  await new Promise<void>((resolve) => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => {
        resolve();
      });
    }
  });
  clearTimeout(pending);
  runnerWatcher.close();
  await stop();
  await vite.close();
}

/**
 * Hand the command to the server binary, as if it had been run directly.
 * `started` is called once the binary runs, with whether it is still running.
 */
async function delegate(
  root: string,
  arguments_: readonly string[],
  started?: (running: () => boolean) => Promise<void>,
): Promise<number> {
  const binary = await serverBinary(root);
  const child = spawn(binary, arguments_, { cwd: root, stdio: 'inherit' });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal));
  }
  const exited = new Promise<number>((resolve, reject) => {
    child.on('error', (error) => {
      reject(new CommandFailed(`${binary} could not be started`, { cause: error }));
    });
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
  await started?.(() => child.exitCode === null && child.signalCode === null);
  return exited;
}

/** The value after `name` among the arguments, as the server binary reads its options. */
function optionValue(arguments_: readonly string[], name: string): string | undefined {
  const index = arguments_.indexOf(name);
  return index === -1 ? undefined : arguments_[index + 1];
}

/**
 * Where `spark start` listens, decided as the server decides it: the
 * options, then the release's `server` settings, then localhost:3000.
 */
async function startAddress(
  root: string,
  arguments_: readonly string[],
): Promise<{ host: string; port: number }> {
  let settings: { host?: unknown; port?: unknown } = {};
  const build = optionValue(arguments_, '--build') ?? '.build';
  try {
    const config: unknown = JSON.parse(
      await readFile(path.join(root, build, 'production', 'config.json'), 'utf8'),
    );
    if (typeof config === 'object' && config !== null && 'server' in config) {
      const { server } = config;
      if (typeof server === 'object' && server !== null) settings = server;
    }
  } catch (error) {
    // Without a release the server says what is missing; this only labels the address.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const port = Number(
    optionValue(arguments_, '--port') ??
      (typeof settings.port === 'number' ? settings.port : undefined) ??
      3000,
  );
  const host =
    optionValue(arguments_, '--host') ??
    (typeof settings.host === 'string' ? settings.host : undefined) ??
    'localhost';
  return { host, port };
}

/** The first address other machines on the network reach this one at, if any. */
function networkAddress(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    const found = addresses?.find((address) => address.family === 'IPv4' && !address.internal);
    if (found !== undefined) return found.address;
  }
  return undefined;
}

/** `spark start`: the heading and addresses, then the server binary's own output. */
async function start(root: string, arguments_: readonly string[]): Promise<number> {
  const progress = new Progress();
  progress.heading(await version(), 'start');
  const started = performance.now();
  const { host, port } = await startAddress(root, arguments_);
  const scheme = arguments_.includes('--tls') ? 'https' : 'http';
  const url = (name: string): string =>
    `${scheme}://${isIPv6(name) ? `[${name}]` : name}:${String(port)}`;
  const everywhere = host === '0.0.0.0' || host === '::';
  progress.fact('Local', url(everywhere ? 'localhost' : host));
  const network = everywhere ? networkAddress() : undefined;
  if (network !== undefined) progress.fact('Network', url(network));
  environmentFacts(progress, root, 'production');
  progress.line();
  return delegate(root, arguments_, async (running) => {
    const reachable = everywhere || host === 'localhost' ? '127.0.0.1' : host;
    if ((await accepting(port, reachable)) && running()) {
      progress.line(
        `${progress.style('green', '✓')} Ready in ${duration(performance.now() - started)}`,
      );
    }
  });
}

/**
 * Fill in the process's environment from the project's `.env` files, the way
 * Vite reads them: `.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`.
 * Variables already set win, so a deployment's environment is never
 * overridden. Everything Spark starts from here inherits the result.
 */
/** The `.env` files `mode` reads that exist, those that win first. */
function environmentFiles(root: string, mode: 'development' | 'production'): string[] {
  return [`.env.${mode}.local`, '.env.local', `.env.${mode}`, '.env'].filter((file) =>
    existsSync(path.join(root, file)),
  );
}

function environmentFacts(
  progress: Progress,
  root: string,
  mode: 'development' | 'production',
): void {
  const files = environmentFiles(root, mode);
  if (files.length > 0) progress.fact('Environments', files.join(', '));
}

function loadEnvironmentFiles(root: string, mode: 'development' | 'production'): void {
  for (const [name, value] of Object.entries(loadEnv(mode, root, ''))) {
    process.env[name] ??= value;
  }
}

async function main(arguments_: readonly string[]): Promise<number> {
  const root = process.cwd();
  const [command] = arguments_;
  loadEnvironmentFiles(root, command === 'dev' ? 'development' : 'production');
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
      console.log(USAGE);
      return command === undefined ? 1 : 0;
    case 'build':
      await build(root, arguments_.includes('--verbose'));
      return 0;
    case 'dev':
      await dev(root, arguments_.slice(1));
      return 0;
    case 'start':
      if (arguments_.includes('--help')) return delegate(root, arguments_);
      return start(root, arguments_);
    default:
      return delegate(root, arguments_);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const heading = styleText('red', 'Error:', { stream: process.stderr });
  if (error instanceof CommandFailed) {
    console.error(`\n${heading} ${error.message}`);
  } else {
    console.error(`\n${heading}`, error);
  }
  process.exitCode = 1;
}

function viteOrigin(vite: ViteDevServer): string {
  const address = vite.httpServer?.address();
  if (address === null || address === undefined || typeof address === 'string') {
    throw new CommandFailed('the Vite dev server is not listening on a TCP port');
  }
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  return `http://${host}:${String(address.port)}`;
}
