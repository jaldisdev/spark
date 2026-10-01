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

import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { build } from 'rolldown';
import {
  createServerHotChannel,
  DevEnvironment,
  type HotPayload,
  type Plugin,
  type ViteDevServer,
} from 'vite';

const SERVER_ENVIRONMENTS = ['rsc', 'ssr'] as const;
const INVOKE_PREFIX = '/__spark/environments/';
const VERSION_PATH = '/__spark/version';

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
export function devRunner(options: DevRunnerOptions): Plugin {
  // The endpoint hands out transformed server source, so only the isolates
  // that were given this token may use it.
  const token = randomBytes(32).toString('hex');
  return {
    name: 'spark:dev-runner',
    apply: 'serve',
    config() {
      const environment = {
        // Spark's runtime cannot load Node packages as they are installed,
        // so every dependency goes through Vite and its optimizer.
        resolve: { noExternal: true as const },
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
      return {
        environments: Object.fromEntries(SERVER_ENVIRONMENTS.map((name) => [name, environment])),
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
