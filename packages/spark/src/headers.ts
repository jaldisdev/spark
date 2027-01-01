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

// The incoming request's headers and cookies, for server components, server
// actions and route handlers.

import { currentRequest, shellHole } from './runtime/request.js';

/** The request's headers. Read-only: changing them would change nothing. */
export function headers(): Promise<Headers> {
  const store = currentRequest('headers()');
  if (store.shell) return shellHole(store, 'headers()');
  return Promise.resolve(new Headers(store.request.headers));
}

export type CookieOptions = {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
  partitioned?: boolean;
};

export type Cookie = { name: string; value: string };

export type Cookies = {
  get(name: string): Cookie | undefined;
  getAll(): Cookie[];
  has(name: string): boolean;
  /**
   * Only in server actions and route handlers: rendering has already sent its headers. Also
   * takes the cookie as one object, `{ name, value, ...options }`.
   */
  set(name: string, value: string, options?: CookieOptions): void;
  set(cookie: Cookie & CookieOptions): void;
  delete(name: string, options?: Pick<CookieOptions, 'path' | 'domain'>): void;
};

function parseCookieHeader(header: string | null): Map<string, string> {
  const parsed = new Map<string, string>();
  for (const pair of (header ?? '').split(';')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;
    const name = pair.slice(0, separator).trim();
    const raw = pair.slice(separator + 1).trim();
    if (name === '' || parsed.has(name)) continue;
    let value = raw;
    try {
      value = decodeURIComponent(raw);
    } catch {
      // A value that is not valid percent-encoding is kept as it was sent.
    }
    parsed.set(name, value);
  }
  return parsed;
}

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function serialize(name: string, value: string, options: CookieOptions): string {
  if (!NAME.test(name)) throw new TypeError(`'${name}' is not a valid cookie name`);
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path ?? '/'}`];
  if (options.domain !== undefined) parts.push(`Domain=${options.domain}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${String(Math.floor(options.maxAge))}`);
  if (options.expires !== undefined) parts.push(`Expires=${options.expires.toUTCString()}`);
  if (options.httpOnly === true) parts.push('HttpOnly');
  if (options.secure === true) parts.push('Secure');
  if (options.sameSite !== undefined) {
    parts.push(`SameSite=${options.sameSite.charAt(0).toUpperCase()}${options.sameSite.slice(1)}`);
  }
  if (options.partitioned === true) parts.push('Partitioned');
  return parts.join('; ');
}

/** The request's cookies, including those set earlier in the same request. */
export function cookies(): Promise<Cookies> {
  const store = currentRequest('cookies()');
  if (store.shell) return shellHole(store, 'cookies()');
  const values = (): Map<string, string> => {
    const merged = parseCookieHeader(store.request.headers.get('cookie'));
    for (const [name, value] of store.cookieValues) {
      if (value === undefined) merged.delete(name);
      else merged.set(name, value);
    }
    return merged;
  };
  const mutable = (method: string): void => {
    if (store.phase === 'render') {
      throw new Error(
        `cookies().${method}() can only be called in middleware, a server action or a route handler: a page's headers are sent before it finishes rendering`,
      );
    }
  };
  return Promise.resolve({
    get(name) {
      const value = values().get(name);
      return value === undefined ? undefined : { name, value };
    },
    getAll() {
      return [...values()].map(([name, value]) => ({ name, value }));
    },
    has(name) {
      return values().has(name);
    },
    set(
      nameOrCookie: string | (Cookie & CookieOptions),
      value?: string,
      options: CookieOptions = {},
    ) {
      mutable('set');
      const {
        name,
        value: cookieValue,
        ...cookieOptions
      } = typeof nameOrCookie === 'string'
        ? { name: nameOrCookie, value: value ?? '', ...options }
        : nameOrCookie;
      store.setCookies.set(name, serialize(name, cookieValue, cookieOptions));
      store.cookieValues.set(name, cookieValue);
    },
    delete(name, options = {}) {
      mutable('delete');
      store.setCookies.set(
        name,
        serialize(name, '', { ...options, maxAge: 0, expires: new Date(0) }),
      );
      store.cookieValues.set(name, undefined);
    },
  });
}
