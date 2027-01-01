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

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { defineConfig } from './config.js';
import { getResponseFromConfig, REWRITE_HEADER } from './testing.js';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
// The most recently built one, so a stale build does not answer for new code.
const binary =
  process.env['SPARK_BINARY'] ??
  [path.join(repository, 'target/debug/spark'), path.join(repository, 'target/release/spark')]
    .filter((candidate) => existsSync(candidate))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0];

const config = defineConfig({
  redirects: [
    {
      source: '/contacts',
      destination: '/login?next=/contacts',
      permanent: false,
      missing: [{ type: 'cookie', key: 'auth' }],
    },
  ],
  rewrites: {
    afterFiles: [
      {
        source: '/[locale]/contacts/[...rest]',
        destination: '/[locale]/connections/[...rest]',
        missing: [{ type: 'cookie', key: 'identity', value: 'organization' }],
      },
    ],
    fallback: [{ source: '/[locale]/[alias]', destination: '/[locale]/streams/[alias]' }],
  },
  headers: [{ source: '/[[...path]]', headers: [{ key: 'x-frame-options', value: 'DENY' }] }],
});

describe.skipIf(binary === undefined)('getResponseFromConfig (needs a built spark binary)', () => {
  const visit = (url: string, cookies: Record<string, string> = {}, routes?: string[]) =>
    getResponseFromConfig(
      config,
      { url: `http://localhost:3000${url}`, cookies },
      { ...(binary === undefined ? {} : { binary }), ...(routes === undefined ? {} : { routes }) },
    );

  it('redirects a reader without a session', async () => {
    const response = await visit('/contacts');
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/login?next=/contacts');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  it('leaves a signed-in reader alone', async () => {
    const response = await visit('/contacts', { auth: '1' });
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get(REWRITE_HEADER)).toBeNull();
  });

  it('rewrites by cookie', async () => {
    const reader = await visit('/en/contacts/requests', { auth: '1' });
    expect(reader.headers.get(REWRITE_HEADER)).toBe('/en/connections/requests');
    const organization = await visit('/en/contacts/requests', { identity: 'organization' });
    expect(organization.headers.get(REWRITE_HEADER)).toBeNull();
  });

  it('falls back only when no route matches', async () => {
    const routes = ['[locale]/about/page.tsx'];
    expect((await visit('/en/about', {}, routes)).headers.get(REWRITE_HEADER)).toBeNull();
    expect((await visit('/en/news', {}, routes)).headers.get(REWRITE_HEADER)).toBe(
      '/en/streams/news',
    );
  });
});
