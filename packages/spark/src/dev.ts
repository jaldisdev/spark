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

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { builtinModules } from 'node:module';
import path from 'node:path';

import { build } from 'rolldown';
import {
  createServerHotChannel,
  DevEnvironment,
  type HotPayload,
  isFileServingAllowed,
  searchForWorkspaceRoot,
  type Plugin,
  type ViteDevServer,
} from 'vite';

import { requestLine } from './terminal.js';

const SERVER_ENVIRONMENTS = ['rsc', 'ssr'] as const;
const INVOKE_PREFIX = '/__spark/environments/';
const VERSION_PATH = '/__spark/version';
const ERROR_PATH = '/__spark/error';

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

const SOURCE_PATH = '/__spark/source';

export type DevRunnerOptions = {
  runtimeDirectory: string;
  rscEntry: string;
  buildDirectory: string;
};

/**
 * Lets Spark's isolates load server modules from the Vite dev server.
 *
 * The server environments get a transport of their own instead of running
 * in Node, an endpoint answers the isolates' module requests, and a runner
 * bundle for the isolates is written to `dev/runner.js` in the build directory.
 */
const CLIENT_ENTRIES = [
  'src/app/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
  'src/routes.{js,mjs,ts,mts}',
  'src/routes/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
  '!**/*.{test,spec}.*',
  '!**/*.d.{ts,mts,cts}',
];

/** This package's version, for the CLI's heading and the error overlay. */
export async function sparkVersion(): Promise<string> {
  const manifest = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { version?: unknown };
  return typeof manifest.version === 'string' ? manifest.version : 'unknown';
}

export function devRunner(options: DevRunnerOptions): Plugin {
  // The endpoint hands out transformed server source, so only the isolates
  // that were given this token may use it. `spark dev` keeps one for all of
  // Vite's restarts: the server it started still serves the pages the browser
  // reloads into until it is restarted on the new runner.
  const token = process.env[DEV_TOKEN_VARIABLE] ?? randomBytes(32).toString('hex');
  return {
    name: 'spark:dev-runner',
    apply: 'serve',
    async config(userConfig) {
      const environment = {
        resolve: {
          // Spark's runtime cannot load Node packages as they are installed,
          // so every dependency goes through Vite and its optimizer.
          noExternal: true as const,
          // What the isolate's own loader provides instead: `spark:` modules
          // from Rust, and the Node built-ins it stands in for.
          builtins: [...builtinModules, /^node:/, /^spark:/],
        },
        dev: {
          createEnvironment: (
            name: string,
            config: ConstructorParameters<typeof DevEnvironment>[1],
          ) =>
            new DevEnvironment(name, config, {
              hot: true,
              transport: createServerHotChannel(),
              remoteRunner: { inlineSourceMap: true },
            }),
        },
      };
      const root = path.resolve(userConfig.root ?? process.cwd());
      return {
        environments: {
          ...Object.fromEntries(SERVER_ENVIRONMENTS.map((name) => [name, environment])),
          // Without entries, the optimizer only learns of a package when the
          // browser first asks for a module using it, then optimizes again and
          // the modules already loaded go stale: a first visit to a part of
          // the app fails to load or reloads. Crawling from the route files
          // reaches every client module the app can render, and settles the
          // packages once, at startup.
          //
          // Spark itself stays out: the browser entry loads its runtime from
          // the package's files, so a pre-bundled `navigation` or `link` would
          // carry a second router whose hooks never see the page's context,
          // and whose import of the RSC plugin would have to resolve from the
          // application, where a strict installation does not put it.
          client: { optimizeDeps: { entries: CLIENT_ENTRIES, exclude: ['@jaldis/spark'] } },
        },
        define: {
          // The development overlay shows files relative to the project.
          __SPARK_DEV_ROOT__: JSON.stringify(root),
          // Copied errors say which Spark they happened in.
          __SPARK_VERSION__: JSON.stringify(await sparkVersion()),
        },
        server: {
          // The browser loads Spark's own client modules from wherever the
          // package is, which may be outside the project when it is linked.
          // Setting this replaces Vite's default, so the workspace stays in.
          fs: { allow: [searchForWorkspaceRoot(root), path.dirname(options.runtimeDirectory)] },
          // Spark's overlay shows build errors along with the others.
          hmr: { overlay: false },
        },
      };
    },
    configureServer(server) {
      let version = 0;
      const bump = (): void => {
        version += 1;
      };
      server.watcher.on('change', bump);
      server.watcher.on('add', bump);
      server.watcher.on('unlink', bump);

      server.middlewares.use((request, response, next) => {
        if (request.url === ERROR_PATH && request.method === 'POST') {
          if (request.headers.authorization !== `Bearer ${token}`) {
            response.statusCode = 403;
            response.end();
            return;
          }
          readJson(request)
            .then((reported) => {
              // Pages already open, such as one navigating on the client.
              // A page still loading gets the error in its HTML instead.
              server.ws.send({ type: 'custom', event: 'spark:server-error', data: reported });
              response.statusCode = 204;
              response.end();
            })
            .catch((error: unknown) => {
              server.config.logger.error(
                `spark: a server error report was unreadable: ${String(error)}`,
              );
              response.statusCode = 400;
              response.end();
            });
          return;
        }
        if (request.url?.startsWith(`${SOURCE_PATH}?`) === true) {
          serveSource(server, request, response).catch((error: unknown) => {
            next(error);
          });
          return;
        }
        if (request.url === VERSION_PATH) {
          const authorized = request.headers.authorization === `Bearer ${token}`;
          response.statusCode = authorized ? 200 : 403;
          response.end(authorized ? String(version) : undefined);
          return;
        }
        if (request.url?.startsWith(INVOKE_PREFIX) !== true) {
          next();
          return;
        }
        handleInvoke(server, token, request, response).catch((error: unknown) => {
          server.config.logger.error(`spark: answering a module request failed: ${String(error)}`);
          if (!response.headersSent) response.statusCode = 500;
          response.end();
        });
      });
      server.httpServer?.once('listening', () => {
        writeRunner(server, options, token).catch((error: unknown) => {
          server.config.logger.error(`spark: writing the dev runner failed: ${String(error)}`);
        });
      });
    },
  };
}

async function handleInvoke(
  server: ViteDevServer,
  token: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}`) {
    response.statusCode = 403;
    response.end();
    return;
  }
  const name = request.url?.slice(INVOKE_PREFIX.length).split('/')[0] ?? '';
  const environment = server.environments[name];
  if (environment === undefined || !(environment instanceof DevEnvironment)) {
    response.statusCode = 404;
    response.end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as HotPayload;
  const answer = await environment.hot.handleInvoke(payload);
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(answer));
}

async function writeRunner(
  server: ViteDevServer,
  options: DevRunnerOptions,
  token: string,
): Promise<void> {
  const address = server.httpServer?.address();
  if (address === null || address === undefined || typeof address === 'string') {
    throw new Error('the dev server is not listening on a TCP port');
  }
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  const outputDirectory = path.resolve(server.config.root, options.buildDirectory, 'dev');
  await mkdir(outputDirectory, { recursive: true });
  await build({
    input: path.join(options.runtimeDirectory, 'dev-runner.js'),
    cwd: server.config.root,
    platform: 'neutral',
    logLevel: 'silent',
    transform: {
      define: {
        __SPARK_DEV_SERVER__: JSON.stringify(`http://${host}:${String(address.port)}`),
        __SPARK_DEV_TOKEN__: JSON.stringify(token),
        __SPARK_RSC_ENTRY__: JSON.stringify(options.rscEntry),
      },
    },
    output: { file: path.join(outputDirectory, 'runner.js'), format: 'esm' },
  });
  await writeFile(path.join(outputDirectory, 'ready'), new Date().toISOString());
}

/**
 * The original text of a source file, for the overlay's code frames: an
 * absolute path, a path under the project (`/src/…`) or a `/@fs/` path. Only
 * what Vite itself would serve.
 */
async function serveSource(
  server: ViteDevServer,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const asked = new URL(request.url ?? '', 'http://localhost').searchParams.get('file') ?? '';
  const relative = asked.startsWith('/@fs/') ? asked.slice('/@fs'.length) : asked;
  const candidates = [path.join(server.config.root, relative), relative];
  for (const file of candidates) {
    if (!(await isFile(file)) || !isFileServingAllowed(file, server)) continue;
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end(await readFile(file, 'utf8'));
    return;
  }
  response.statusCode = 404;
  response.end();
}

/** Where `spark dev` runs the Spark server; set before Vite starts. */
export const DEV_BACKEND_VARIABLE = 'SPARK_DEV_BACKEND';

/** The token the dev runner's isolates use with Vite; set by `spark dev` before Vite starts. */
export const DEV_TOKEN_VARIABLE = 'SPARK_DEV_TOKEN';

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Whether Vite answers this path itself: its own modules, source and public files. */
async function servedByVite(server: ViteDevServer, requested: string): Promise<boolean> {
  // Spark's own endpoints are at the root; Vite's modules and the
  // application's files are under the base path, which Vite takes off.
  if (requested.startsWith('/__')) return true;
  const base = server.config.base;
  const pathname =
    base !== '/' && requested.startsWith(base) ? `/${requested.slice(base.length)}` : requested;
  if (
    pathname.startsWith('/@') ||
    pathname.startsWith('/__') ||
    pathname.startsWith('/node_modules/')
  ) {
    return true;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (error) {
    // Not a path a file could have; the server will answer it.
    if (error instanceof URIError) return false;
    throw error;
  }
  const { root, publicDir } = server.config;
  return (
    (await isFile(path.join(root, decoded))) ||
    (publicDir !== '' && (await isFile(path.join(publicDir, decoded))))
  );
}

const RESTARTING = `<!DOCTYPE html><html><head><meta http-equiv="refresh" content="1"><title>Starting</title></head>
<body style="font-family: system-ui; padding: 2rem">The Spark server is starting; this page reloads by itself.</body></html>`;

/** What a request to the server was, for the log. */
function requestKind(request: IncomingMessage): 'page' | 'navigation' | 'action' | 'fetch' {
  const accept = request.headers.accept ?? '';
  if (request.headers['spark-action'] !== undefined) return 'action';
  if (accept.includes('text/x-component')) return 'navigation';
  if (accept.includes('text/html')) return 'page';
  return 'fetch';
}

function proxy(backend: URL, request: IncomingMessage, response: ServerResponse): void {
  const started = performance.now();
  // Prefetches would drown out the navigations they prepare.
  if (request.headers['spark-prefetch'] === undefined) {
    response.once('finish', () => {
      const kind = requestKind(request);
      // A page's own requests for data would bury the pages; only failures show
      if (kind === 'fetch' && response.statusCode < 400) return;
      console.log(
        requestLine({
          method: request.method ?? 'GET',
          path: request.url ?? '/',
          status: response.statusCode,
          milliseconds: performance.now() - started,
          ...(kind === 'page' ? {} : { kind }),
        }),
      );
    });
  }
  const forwarded = httpRequest(
    {
      hostname: backend.hostname,
      port: backend.port,
      method: request.method,
      path: request.url,
      // The original Host stays, so host routing works as in production.
      headers: {
        ...request.headers,
        'x-forwarded-proto': 'http',
        'x-forwarded-for': request.socket.remoteAddress ?? '',
      },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers);
      answer.pipe(response);
    },
  );
  forwarded.on('error', (error: NodeJS.ErrnoException) => {
    if (response.headersSent) {
      response.destroy(error);
      return;
    }
    if (error.code === 'ECONNREFUSED') {
      response.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'retry-after': '1' });
      response.end(RESTARTING);
      return;
    }
    response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`the Spark server could not be reached: ${error.message}\n`);
  });
  request.pipe(forwarded);
}

/**
 * In `spark dev`, Vite faces the browser: it answers its own modules and the
 * application's files, and hands everything else (pages, navigations,
 * actions, route handlers) to the Spark server behind it.
 */
export function devProxy(): Plugin {
  return {
    name: 'spark:dev-proxy',
    apply: 'serve',
    // Ahead of the RSC plugin's own request handling, which needs Node.
    enforce: 'pre',
    configureServer(server) {
      const configured = process.env[DEV_BACKEND_VARIABLE];
      if (configured === undefined) return;
      const backend = new URL(configured);
      server.middlewares.use((request, response, next) => {
        const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
        servedByVite(server, pathname)
          .then((vite) => {
            if (vite) next();
            else proxy(backend, request, response);
          })
          .catch((error: unknown) => {
            next(error);
          });
      });
    },
  };
}
