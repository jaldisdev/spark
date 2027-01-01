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

// Interrupts: stop rendering and answer the request differently. They throw,
// so code after them does not run. React carries the `digest` to the browser,
// which is how a boundary on either side recognises them.

const HTTP_PREFIX = 'SPARK_HTTP';
const REDIRECT_PREFIX = 'SPARK_REDIRECT';

export type Interrupt =
  | { kind: 'http'; status: number; message: string | undefined }
  | { kind: 'redirect'; status: 307 | 308; location: string };

class InterruptError extends Error {
  readonly digest: string;

  constructor(message: string, digest: string) {
    super(message);
    this.name = 'SparkInterrupt';
    this.digest = digest;
  }
}

/** Answer 404 with the nearest `not-found.tsx`. */
export function notFound(): never {
  throw new InterruptError('notFound() was called', `${HTTP_PREFIX};404`);
}

/** Answer 403 with the nearest `forbidden.tsx`. */
export function forbidden(): never {
  throw new InterruptError('forbidden() was called', `${HTTP_PREFIX};403`);
}

/** Answer 401 with the nearest `unauthorized.tsx`. */
export function unauthorized(): never {
  throw new InterruptError('unauthorized() was called', `${HTTP_PREFIX};401`);
}

/**
 * Answer with any client or server error status, rendered by the nearest
 * `error.tsx`, which receives `status` and `message`.
 */
export function httpError(status: number, options: { message?: string } = {}): never {
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    throw new RangeError(`httpError() needs a status from 400 to 599, not ${String(status)}`);
  }
  const message = options.message ?? '';
  throw new InterruptError(
    `httpError(${String(status)}) was called`,
    `${HTTP_PREFIX};${String(status)};${encodeURIComponent(message)}`,
  );
}

/** Send the client elsewhere for this request (307). */
export function redirect(location: string): never {
  throw new InterruptError(
    `redirect(${location})`,
    `${REDIRECT_PREFIX};307;${encodeURIComponent(location)}`,
  );
}

/** Send the client elsewhere for good (308). */
export function permanentRedirect(location: string): never {
  throw new InterruptError(
    `permanentRedirect(${location})`,
    `${REDIRECT_PREFIX};308;${encodeURIComponent(location)}`,
  );
}

/** The interrupt an error stands for, if it is one. */
export function interruptOf(error: unknown): Interrupt | undefined {
  if (typeof error !== 'object' || error === null || !('digest' in error)) return undefined;
  const digest = error.digest;
  if (typeof digest !== 'string') return undefined;
  const [prefix, code, detail] = digest.split(';');
  const status = Number(code);
  if (prefix === HTTP_PREFIX && Number.isInteger(status)) {
    const message = detail === undefined || detail === '' ? undefined : decodeURIComponent(detail);
    return { kind: 'http', status, message };
  }
  if (prefix === REDIRECT_PREFIX && (status === 307 || status === 308) && detail !== undefined) {
    return { kind: 'redirect', status, location: decodeURIComponent(detail) };
  }
  return undefined;
}
