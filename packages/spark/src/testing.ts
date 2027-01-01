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

import { spawn } from 'node:child_process';

import { resolveConfig, type SparkConfig } from './config.js';

export type TestRequest = {
  url: string;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
};

export type TestOptions = {
  /**
   * The application's route files as a routes directory lays them out
   * (`blog/[slug]/page.tsx`). Rewrites after files give way to routes of
   * fixed text, and fallback rewrites apply only when no route matches;
   * without the list, no route is taken to answer.
   */
  routes?: readonly string[];
  /** The `spark` executable. Defaults to `$SPARK_BINARY`, then `spark` on the path. */
  binary?: string;
};

/** The header that carries where a rewrite led, as a path with its query. */
export const REWRITE_HEADER = 'spark-rewrite';

type Outcome = {
  status: number;
  headers: [string, string][];
  location: string | null;
  rewrite: string | null;
};

function isOutcome(value: unknown): value is Outcome {
  if (typeof value !== 'object' || value === null) return false;
  const outcome = value as Record<string, unknown>;
  return (
    typeof outcome['status'] === 'number' &&
    Array.isArray(outcome['headers']) &&
    (outcome['location'] === null || typeof outcome['location'] === 'string') &&
    (outcome['rewrite'] === null || typeof outcome['rewrite'] === 'string')
  );
}

function run(binary: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['rules'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    child.on('error', (error) => {
      reject(new Error(`running ${binary} failed`, { cause: error }));
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve(Buffer.concat(output).toString('utf8'));
      } else {
        const message = Buffer.concat(errors).toString('utf8').trim();
        reject(new Error(`${binary} rules failed: ${message}`));
      }
    });
    child.stdin.end(input);
  });
}

/**
 * What the server's headers, redirects and rewrites from `spark.config.ts` do
 * with a request, computed by the same Rust code the server runs. Static
 * files are not considered.
 *
 * A redirect answers with its status and `location`; a rewrite answers 200
 * with the target in the `spark-rewrite` header. Configured headers are set
 * either way.
 */
export async function getResponseFromConfig(
  config: SparkConfig,
  request: TestRequest,
  options: TestOptions = {},
): Promise<Response> {
  const resolved = await resolveConfig(config);
  const headers = Object.entries(request.headers ?? {});
  const cookies = Object.entries(request.cookies ?? {});
  if (cookies.length > 0) {
    headers.push([
      'cookie',
      cookies.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('; '),
    ]);
  }
  const input = JSON.stringify({
    config: resolved.server,
    request: { url: request.url, headers },
    routes: options.routes ?? null,
  });
  const binary = options.binary ?? process.env['SPARK_BINARY'] ?? 'spark';
  const parsed: unknown = JSON.parse(await run(binary, input));
  if (!isOutcome(parsed)) throw new Error(`${binary} rules answered with an unexpected shape`);

  const response = new Headers(parsed.headers);
  if (parsed.location !== null) response.set('location', parsed.location);
  if (parsed.rewrite !== null) response.set(REWRITE_HEADER, parsed.rewrite);
  return new Response(null, { status: parsed.status, headers: response });
}
