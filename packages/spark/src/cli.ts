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
import { watch } from 'node:fs';
import { access, copyFile, mkdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import path from 'node:path';

import { createBuilder, createServer, loadEnv, type ViteDevServer } from 'vite';

import { DEV_BACKEND_VARIABLE } from './dev.js';
import { newReleaseId, publishRelease, RELEASE_VARIABLE, releaseDirectory } from './release.js';

const USAGE = `Usage: spark <command> [options]

Commands:
  dev      Develop: Vite on --port (default 3000) in front of the Spark server,
           which restarts when routes or native code change.
  build    Build the application into .build/production. With a Cargo.toml,
           its native code is compiled into the server binary as well.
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

/** Run a command with the terminal attached and resolve with its output if asked. */
function run(
  command: string,
  arguments_: readonly string[],
  options: { cwd: string; capture?: boolean; env?: Record<string, string> },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, arguments_, {
      cwd: options.cwd,
      env: options.env === undefined ? process.env : { ...process.env, ...options.env },
      stdio: ['inherit', options.capture === true ? 'pipe' : 'inherit', 'inherit'],
    });
    const output: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => output.push(chunk));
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

/** Build the native code with Cargo. */
async function cargoBuild(root: string, profile: 'release' | 'debug'): Promise<void> {
  const present: string[] = [];
  for (const source of WATCHED_SOURCES) {
    if (await exists(path.join(root, 'src', source))) present.push(source);
  }
  await run('cargo', profile === 'release' ? ['build', '--release'] : ['build'], {
    cwd: root,
    env: { SPARK_SOURCE_LAYOUT: present.join(',') },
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
  const configured = process.env['SPARK_BINARY'];
  if (configured !== undefined) return configured;
  const prebuilt = prebuiltBinary();
  if (prebuilt !== undefined && (await exists(prebuilt))) return prebuilt;
  throw new CommandFailed(
    `no Spark server binary was found: there is no prebuilt one for ${platformName()}, so build the application with a Cargo.toml (see docs/native.md), or point SPARK_BINARY at a spark binary`,
  );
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

async function build(root: string): Promise<void> {
  // The release is published only when everything is in it, so a server
  // starting meanwhile never finds a release without its binary.
  const id = newReleaseId();
  process.env[RELEASE_VARIABLE] = id;
  const buildDirectory = path.join(root, '.build');
  const release = releaseDirectory(buildDirectory, id);
  try {
    const builder = await createBuilder({ root });
    await builder.buildApp();
    if (await exists(path.join(root, 'Cargo.toml'))) {
      console.log('spark: compiling the native code');
      await cargoBuild(root, 'release');
      const target = path.join(release, APPLICATION_SERVER);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(await nativeBinary(root, 'release'), target);
      await run(target, ['types', '--out', path.join(root, '.build/types/native.d.ts')], {
        cwd: root,
      });
    }
    // A tree the server would refuse never becomes the current release.
    const ownServer = path.join(release, APPLICATION_SERVER);
    const checker = (await exists(ownServer)) ? ownServer : process.env['SPARK_BINARY'];
    if (checker === undefined) {
      console.log(
        'spark: no server binary to check the route tree and prerender pages with (set SPARK_BINARY)',
      );
    } else {
      await run(checker, ['routes', '--check', '--directory', release], { cwd: root });
      // Pages with `export const prerender = true`, rendered by the release's
      // own server so they come out exactly as it would render them.
      await run(checker, ['prerender', '--directory', release], { cwd: root });
    }
  } catch (error) {
    await rm(release, { recursive: true, force: true });
    throw error;
  }
  await publishRelease(buildDirectory, id);
  console.log(`spark: release ${id} is current`);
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
  const native = await exists(path.join(root, 'Cargo.toml'));
  const backendPort = await freePort();
  process.env[DEV_BACKEND_VARIABLE] = `http://127.0.0.1:${String(backendPort)}`;

  const compile = async (): Promise<string> => {
    console.log('spark: compiling the native code');
    await cargoBuild(root, 'debug');
    const binary = await nativeBinary(root, 'debug');
    await run(binary, ['types', '--out', path.join(root, '.build/types/native.d.ts')], {
      cwd: root,
    });
    return binary;
  };
  let binary = native ? await compile() : await serverBinary(root);

  const vite = await createServer({
    root,
    server: { port: portOption(arguments_), strictPort: true },
  });
  await vite.listen();
  vite.printUrls();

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
      env: { ...process.env, SPARK_DEV_ORIGIN: viteOrigin(vite) },
    });
  };

  // One restart for a burst of changes, never two at once.
  let pending: NodeJS.Timeout | undefined;
  let restarting = Promise.resolve();
  let recompile = false;
  const restart = (reason: string, compileFirst = false): void => {
    recompile ||= compileFirst;
    clearTimeout(pending);
    pending = setTimeout(() => {
      const compileNow = recompile;
      recompile = false;
      restarting = restarting.then(async () => {
        try {
          if (compileNow) binary = await compile();
          console.log(`spark: ${reason}; restarting the server`);
          await start();
        } catch (error) {
          // The old server keeps running until the code compiles again.
          console.error(`spark: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    }, 100);
  };

  // The dev runner is rewritten whenever Vite (re)starts, with a new token.
  const runnerDirectory = path.join(root, '.build/dev');
  await mkdir(runnerDirectory, { recursive: true });
  const runnerWatcher = watch(runnerDirectory, (_event, name) => {
    if (name === 'ready') restart('the dev runner changed');
  });

  const changed = (file: string): void => {
    if (changesRouteTree(file, root)) restart('the route tree changed');
  };
  vite.watcher.on('add', changed);
  vite.watcher.on('unlink', changed);
  // Routes declared in code may change with any edit to their modules.
  const declarations = path.join(root, 'src/routes');
  vite.watcher.on('change', (file) => {
    const declaring =
      file.startsWith(declarations + path.sep) ||
      (path.dirname(file) === path.dirname(declarations) &&
        /^routes\.[jt]sx?$/.test(path.basename(file)));
    if (declaring) restart('the route declarations changed');
  });
  if (native) {
    vite.watcher.add([path.join(root, 'Cargo.toml')]);
    vite.watcher.on('change', (file) => {
      if (file.endsWith('.rs') || path.basename(file) === 'Cargo.toml') {
        restart(`${path.relative(root, file)} changed`, true);
      }
    });
  }
  await start();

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

/** Hand the command to the server binary, as if it had been run directly. */
async function delegate(root: string, arguments_: readonly string[]): Promise<number> {
  const binary = await serverBinary(root);
  return new Promise((resolve, reject) => {
    const child = spawn(binary, arguments_, { cwd: root, stdio: 'inherit' });
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.on(signal, () => child.kill(signal));
    }
    child.on('error', (error) => {
      reject(new CommandFailed(`${binary} could not be started`, { cause: error }));
    });
    child.on('close', (code) => {
      resolve(code ?? 1);
    });
  });
}

/**
 * Fill in the process's environment from the project's `.env` files, the way
 * Vite reads them: `.env`, `.env.local`, `.env.<mode>`, `.env.<mode>.local`.
 * Variables already set win, so a deployment's environment is never
 * overridden. Everything Spark starts from here inherits the result.
 */
function loadEnvironmentFiles(root: string, mode: 'development' | 'production'): void {
  for (const [name, value] of Object.entries(loadEnv(mode, root, ''))) {
    if (process.env[name] === undefined) process.env[name] = value;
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
      await build(root);
      return 0;
    case 'dev':
      await dev(root, arguments_.slice(1));
      return 0;
    default:
      return delegate(root, arguments_);
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof CommandFailed) {
    console.error(`spark: ${error.message}`);
  } else {
    console.error(error);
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
