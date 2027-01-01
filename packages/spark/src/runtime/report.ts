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

import { requestStorage } from './request.js';

/** Where the development runner listens for server errors to show in the browser. */
export const DEV_ERROR_REPORT = Symbol.for('spark.devErrorReport');

/** A server error as the development overlay shows it. */
export type ServerErrorReport = {
  name: string;
  message: string;
  stack: string;
  /** What the request was doing: rendering, an action, a route handler or middleware. */
  phase: string;
  method: string;
  url: string;
  context?: string;
};

/**
 * Log an unexpected server error and, in development, show it in the
 * browser's error overlay too.
 */
export function reportServerError(error: unknown, context?: string): void {
  if (context === undefined) console.error(error);
  else console.error(`${context}:`, error);
  const store = requestStorage.getStore();
  const report: ServerErrorReport = {
    name: error instanceof Error ? error.name : 'Error',
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? (error.stack ?? error.message) : String(error),
    phase: store?.phase ?? 'render',
    method: store?.request.method ?? 'GET',
    url: store?.request.url ?? '',
    ...(context === undefined ? {} : { context }),
  };
  store?.errors.push(report);
  const hook = (globalThis as Record<symbol, unknown>)[DEV_ERROR_REPORT];
  if (typeof hook === 'function') (hook as (report: ServerErrorReport) => void)(report);
}

/**
 * In development, hand a page's server errors to the error overlay in its
 * HTML: the page is not connected to the dev server yet when they happen.
 */
export function withDevErrors(
  html: ReadableStream<Uint8Array>,
  errors: readonly ServerErrorReport[],
  /** Checks still running that may report more, waited for a few seconds. */
  checks?: Promise<void>,
): ReadableStream<Uint8Array> {
  return html.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async flush(controller) {
        if (checks !== undefined) {
          await Promise.race([checks, new Promise((resolve) => setTimeout(resolve, 3000))]);
        }
        if (errors.length === 0) return;
        const data = JSON.stringify(errors).replace(/</g, '\\u003c');
        controller.enqueue(
          new TextEncoder().encode(
            `<script>(self.__sparkServerErrors ??= []).push(...${data});</script>`,
          ),
        );
      },
    }),
  );
}
