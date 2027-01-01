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

// Runs inside Spark's isolates during development. Server modules are not
// built ahead of time then: each one is fetched from the Vite dev server,
// transformed for its environment, and evaluated here by Vite's own module
// runner, so edits show up on the next request.

import { ESModulesEvaluator, ModuleRunner } from 'vite/module-runner';

import { DEV_ERROR_REPORT, type ServerErrorReport } from './report.js';

declare const __SPARK_DEV_SERVER__: string;
declare const __SPARK_DEV_TOKEN__: string;
declare const __SPARK_RSC_ENTRY__: string;

type EntryModule = {
  default: (request: Request, context?: unknown) => Promise<Response>;
  routeFiles: string[];
  middleware: unknown;
};

function createRunner(environment: string): ModuleRunner {
  return new ModuleRunner(
    {
      transport: {
        async invoke(payload) {
          const response = await fetch(
            `${__SPARK_DEV_SERVER__}/__spark/environments/${environment}/invoke`,
            {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${__SPARK_DEV_TOKEN__}`,
              },
              body: JSON.stringify(payload),
            },
          );
          if (!response.ok) {
            throw new Error(`the dev server answered ${String(response.status)}`);
          }
          return (await response.json()) as { result: unknown } | { error: unknown };
        },
      },
      hmr: false,
      sourcemapInterceptor: 'prepareStackTrace',
    },
    new ESModulesEvaluator(),
  );
}

const runners = new Map<string, ModuleRunner>();

function runnerFor(environment: string): ModuleRunner {
  let runner = runners.get(environment);
  if (runner === undefined) {
    runner = createRunner(environment);
    runners.set(environment, runner);
  }
  return runner;
}

// The RSC plugin reaches across environments through this hook.
Object.defineProperty(globalThis, '__VITE_ENVIRONMENT_RUNNER_IMPORT__', {
  value: (environment: string, id: string): Promise<unknown> => runnerFor(environment).import(id),
  configurable: true,
});

// Server errors show in the browser's overlay, through the dev server.
Object.defineProperty(globalThis, DEV_ERROR_REPORT, {
  value: (report: ServerErrorReport): void => {
    fetch(`${__SPARK_DEV_SERVER__}/__spark/error`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${__SPARK_DEV_TOKEN__}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(report),
    }).catch((failure: unknown) => {
      console.error('showing a server error in the browser failed:', failure);
    });
  },
  configurable: true,
});

let knownVersion: string | undefined;
// Requests whose answer is still being sent, and since when the modules have
// been stale while they ran.
let running = 0;
let staleSince: number | undefined;
// A request that never ends, such as a stream left open, holds back new code
// no longer than this.
const STALE_LIMIT_MS = 10_000;

// Any edit makes every cached module suspect, so the whole cache is dropped
// and the next import re-evaluates from fresh transforms. Not while requests
// are running, though: they load route modules as they render, and would mix
// the old copies with new ones, down to a second, empty request store.
async function dropStaleModules(): Promise<void> {
  const response = await fetch(`${__SPARK_DEV_SERVER__}/__spark/version`, {
    headers: { authorization: `Bearer ${__SPARK_DEV_TOKEN__}` },
  });
  if (!response.ok) throw new Error(`the dev server answered ${String(response.status)}`);
  const version = await response.text();
  if (knownVersion !== undefined && version !== knownVersion) staleSince ??= Date.now();
  knownVersion = version;
  if (staleSince !== undefined && (running === 0 || Date.now() - staleSince > STALE_LIMIT_MS)) {
    for (const runner of runners.values()) runner.clearCache();
    staleSince = undefined;
  }
}

/** `response` with `done` called once its body is sent in full, fails or is cancelled. */
function whenFinished(response: Response, done: () => void): Response {
  const source = response.body;
  if (source === null) {
    done();
    return response;
  }
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    done();
  };
  const reader = source.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (chunk.done) {
          finish();
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      } catch (error) {
        finish();
        controller.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export default async function handler(request: Request, context?: unknown): Promise<Response> {
  await dropStaleModules();
  running += 1;
  let response: Response;
  try {
    const entry = await runnerFor('rsc').import<EntryModule>(__SPARK_RSC_ENTRY__);
    response = await entry.default(request, context);
  } catch (error) {
    running -= 1;
    throw error;
  }
  return whenFinished(response, () => {
    running -= 1;
  });
}

const loaded = await runnerFor('rsc').import<EntryModule>(__SPARK_RSC_ENTRY__);

/** Read once by the server when it builds the route tree. */
export const routeFiles = loaded.routeFiles;

/** Read once by the server, which matches requests to the global middleware. */
export const middleware = loaded.middleware;
