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

import { describe, expect, it } from 'vitest';

import { cookies, headers } from './headers.js';
import {
  createRequestStore,
  requestStorage,
  withCookies,
  type RequestPhase,
} from './runtime/request.js';
import { attributes, dimensions, locals } from './server.js';

function within<T>(
  phase: RequestPhase,
  run: () => Promise<T>,
  cookie = 'theme=dark; session=abc%20123',
): Promise<T> {
  const store = createRequestStore(
    new Request('https://example.test/', { headers: { cookie, 'x-agent': 'test' } }),
  );
  store.phase = phase;
  return requestStorage.run(store, run);
}

describe('headers and cookies', () => {
  it('read the request', async () => {
    await within('render', async () => {
      expect((await headers()).get('x-agent')).toBe('test');
      const jar = await cookies();
      expect(jar.get('session')).toEqual({ name: 'session', value: 'abc 123' });
      expect(jar.has('theme')).toBe(true);
      expect(jar.getAll().map((cookie) => cookie.name)).toEqual(['theme', 'session']);
    });
  });

  it('may only be changed by middleware, actions and route handlers', async () => {
    await within('render', async () => {
      const jar = await cookies();
      expect(() => {
        jar.set('theme', 'light');
      }).toThrow('middleware, a server action or a route handler');
    });
  });

  it('send what an action sets and show it for the rest of the request', async () => {
    const store = createRequestStore(
      new Request('https://example.test/', { headers: { cookie: 'theme=dark' } }),
    );
    store.phase = 'action';
    await requestStorage.run(store, async () => {
      const jar = await cookies();
      jar.set('theme', 'light', { httpOnly: true, sameSite: 'lax', maxAge: 3600 });
      jar.delete('session');
      expect(jar.get('theme')?.value).toBe('light');
      expect(jar.has('session')).toBe(false);
    });
    const response = withCookies(new Response('ok'), store);
    expect(response.headers.getSetCookie()).toEqual([
      'theme=light; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax',
      'session=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    ]);
  });

  it('take the cookie as one object', async () => {
    const store = createRequestStore(new Request('https://example.test/'));
    store.phase = 'action';
    await requestStorage.run(store, async () => {
      const jar = await cookies();
      jar.set({ name: 'tkn', value: 'token', path: '/', maxAge: 900 });
      expect(jar.get('tkn')?.value).toBe('token');
    });
    expect(withCookies(new Response('ok'), store).headers.getSetCookie()).toEqual([
      'tkn=token; Path=/; Max-Age=900',
    ]);
  });

  it('refuse to work outside a request', () => {
    expect(() => cookies()).toThrow('only be used while the server handles a request');
  });
});

describe('locals', () => {
  it('belong to one request', async () => {
    await within('render', async () => {
      (await locals())['user'] = 'ada';
      expect((await locals())['user']).toBe('ada');
    });
    await within('render', async () => {
      expect(await locals()).toEqual({});
    });
  });
});

describe('prerendered pages', () => {
  it('may not read the request', () => {
    const store = createRequestStore(new Request('https://example.test/'));
    store.prerendering = 'handbook/[chapter]/page.tsx';
    requestStorage.run(store, () => {
      expect(() => headers()).toThrow(
        'headers() reads the request, but handbook/[chapter]/page.tsx is prerendered',
      );
      expect(() => cookies()).toThrow('cookies() reads the request');
      expect(() => locals()).toThrow('locals() reads the request');
    });
  });
});

describe('attributes', () => {
  it('reads what Rust middleware set for the request', async () => {
    const store = createRequestStore(
      new Request('https://example.test/'),
      {},
      {
        session: { account: 'ada' },
      },
    );
    await requestStorage.run(store, async () => {
      expect(await attributes()).toEqual({ session: { account: 'ada' } });
    });
    store.prerendering = 'page.tsx';
    requestStorage.run(store, () => {
      expect(() => attributes()).toThrow('attributes() reads the request');
    });
  });
});

describe('static shells', () => {
  it('leave what reads the request waiting, so it becomes a hole', async () => {
    const store = createRequestStore(new Request('https://example.test/'), { language: 'de' });
    store.shell = true;
    const unanswered = Symbol('unanswered');
    const settle = (read: () => Promise<unknown>): Promise<unknown> =>
      Promise.race([
        read(),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(unanswered);
          }, 20);
        }),
      ]);
    await requestStorage.run(store, async () => {
      for (const read of [headers, cookies, locals, dimensions, attributes]) {
        expect(await settle(read)).toBe(unanswered);
      }
    });
  });
});
