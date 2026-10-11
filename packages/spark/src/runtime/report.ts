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

import { requestStorage } from './request.js';

/** Where the development runner listens for server errors to show in the browser. */
export const DEV_ERROR_REPORT = Symbol.for('spark.devErrorReport');

/**
 * Log an unexpected server error and, in development, show it in the
 * browser's error overlay too.
 */
export function reportServerError(error: unknown, context?: string): void {
  if (context === undefined) console.error(error);
  else console.error(`${context}:`, error);
  const described =
    error instanceof Error
      ? { message: error.message, stack: error.stack ?? error.message }
      : { message: String(error), stack: String(error) };
  requestStorage.getStore()?.errors.push(described);
  const report = (globalThis as Record<symbol, unknown>)[DEV_ERROR_REPORT];
  if (typeof report === 'function') (report as (error: unknown) => void)(error);
}

/**
 * In development, open Vite's error overlay at the end of a page whose
 * request had server errors. The page is not connected to Vite yet when they
 * happen, so they travel with it.
 */
export function withDevErrors(
  html: ReadableStream<Uint8Array>,
  errors: readonly { message: string; stack: string }[],
): ReadableStream<Uint8Array> {
  return html.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush(controller) {
        const first = errors[0];
        if (first === undefined) return;
        const error = JSON.stringify({ ...first, plugin: 'spark (server)' }).replace(
          /</g,
          '\\u003c',
        );
        controller.enqueue(
          new TextEncoder().encode(
            `<script type="module">import { ErrorOverlay } from '/@vite/client';document.body.appendChild(new ErrorOverlay(${error}));</script>`,
          ),
        );
      },
    }),
  );
}
