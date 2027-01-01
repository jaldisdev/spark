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

import { ConfigError, defineConfig, resolveConfig, IMAGE_DEFAULTS } from './config.js';

describe('resolveConfig', () => {
  it('turns the server and cache headers off when asked', async () => {
    const { server } = await resolveConfig({ serverHeader: false, cacheHeader: false });
    expect(server.serverHeader).toBe(false);
    expect(server.cacheHeader).toBe(false);
    await expect(resolveConfig({ cacheHeader: 'no' })).rejects.toThrow('cacheHeader');
  });

  it('lists what restarts the dev server', async () => {
    const { dev } = await resolveConfig({ dev: { restartOn: ['../translations'] } });
    expect(dev.restartOn).toEqual(['../translations']);
    await expect(resolveConfig({ dev: { restartOn: [''] } })).rejects.toThrow('dev.restartOn[0]');
    await expect(resolveConfig({ dev: { restart: [] } })).rejects.toThrow('dev');
  });

  it('lets React run outside strict mode', async () => {
    expect((await resolveConfig({ reactStrictMode: false })).reactStrictMode).toBe(false);
    await expect(resolveConfig({ reactStrictMode: 'yes' })).rejects.toThrow('reactStrictMode');
  });

  it('takes the build settings: compiler, constants and Vite', async () => {
    const plugin = { name: 'example' };
    const { build } = await resolveConfig({
      reactCompiler: true,
      define: { API_URL: 'https://api.example.com', 'process.env.REGION': 'eu', DEBUG: false },
      vite: { plugins: [plugin] },
    });
    expect(build.reactCompiler).toBe(true);
    expect(build.define).toEqual({
      API_URL: '"https://api.example.com"',
      'process.env.REGION': '"eu"',
      DEBUG: 'false',
    });
    expect(build.vite.plugins).toEqual([plugin]);
    await expect(resolveConfig({ define: { MISSING: undefined } })).rejects.toThrow(
      'define.MISSING',
    );
    await expect(resolveConfig({ vite: 'nope' })).rejects.toThrow('vite');
  });

  it('defaults everything when there is no configuration', async () => {
    expect(await resolveConfig(undefined)).toEqual({
      middleware: undefined,
      dev: { restartOn: [] },
      reactStrictMode: true,
      build: {
        reactCompiler: false,
        define: {},
        vite: {},
        cacheLife: {
          default: { stale: 300, revalidate: 900, expire: null },
          seconds: { stale: 30, revalidate: 1, expire: 60 },
          minutes: { stale: 300, revalidate: 60, expire: 3600 },
          hours: { stale: 300, revalidate: 3600, expire: 86_400 },
          days: { stale: 300, revalidate: 86_400, expire: 604_800 },
          weeks: { stale: 300, revalidate: 604_800, expire: 2_592_000 },
          max: { stale: 300, revalidate: 2_592_000, expire: 31_536_000 },
        },
        prerenderTimeout: 50,
      },
      server: {
        hosts: {},
        converters: {},
        environment: [],
        redirects: [],
        rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
        headers: [],
        server: {},
        kv: {},
        fetchCache: {},
        images: IMAGE_DEFAULTS,
        serverHeader: true,
        cacheHeader: true,
        actions: { maxBodyBytes: 1024 * 1024, allowedOrigins: [] },
        basePath: '',
        cacheComponents: false,
      },
    });
  });

  it('checks the action settings', async () => {
    const resolved = await resolveConfig({
      actions: { maxBodyBytes: 4096, allowedOrigins: ['proxy.example.com', '*.example.com:8443'] },
    });
    expect(resolved.server.actions).toEqual({
      maxBodyBytes: 4096,
      allowedOrigins: ['proxy.example.com', '*.example.com:8443'],
    });
    const refusals: Array<[unknown, string]> = [
      [{ maxBodyBytes: 0 }, 'actions.maxBodyBytes must be a whole number'],
      [{ allowedOrigins: ['https://proxy.example.com'] }, 'actions.allowedOrigins[0]'],
      [{ allowedOrigins: ['Proxy.example.com'] }, 'in lower case'],
      [{ allowedOrigins: ['pro*.example.com'] }, 'may stand for one label'],
      [{ bodySizeLimit: '1mb' }, 'actions.bodySizeLimit is not a setting Spark knows'],
    ];
    for (const [actions, message] of refusals) {
      await expect(resolveConfig({ actions })).rejects.toThrow(message);
    }
  });

  it('checks the base path', async () => {
    expect((await resolveConfig({ basePath: '/docs/v2' })).server.basePath).toBe('/docs/v2');
    expect((await resolveConfig({ basePath: '' })).server.basePath).toBe('');
    for (const [basePath, message] of [
      ['docs', 'must start with "/"'],
      ['/docs/', 'must not end with "/"'],
      ['/docs//v2', 'must be segments'],
      ['/do cs', 'must be segments'],
    ]) {
      await expect(resolveConfig({ basePath })).rejects.toThrow(message);
    }
  });

  it('checks the cache profiles', async () => {
    const { cacheLife } = (
      await resolveConfig({
        cacheLife: {
          default: { stale: 60 },
          blog: { revalidate: 120, expire: 3600 },
          forever: { revalidate: Infinity },
        },
      })
    ).build;
    expect(cacheLife['default']).toEqual({ stale: 60, revalidate: 900, expire: null });
    // Fields left out come from the redefined default.
    expect(cacheLife['blog']).toEqual({ stale: 60, revalidate: 120, expire: 3600 });
    expect(cacheLife['forever']).toEqual({ stale: 60, revalidate: null, expire: null });
    expect(cacheLife['hours']).toEqual({ stale: 300, revalidate: 3600, expire: 86_400 });
    const refusals: Array<[unknown, string]> = [
      [{ blog: { revalidate: 600, expire: 600 } }, 'cacheLife.blog.expire (600) must be longer'],
      [{ blog: { stale: -1 } }, 'cacheLife.blog.stale must be a whole number'],
      [{ blog: { ttl: 5 } }, 'cacheLife.blog.ttl is not a setting Spark knows'],
      [{ '1st': {} }, 'cacheLife.1st must be named'],
    ];
    for (const [cacheLife, message] of refusals) {
      await expect(resolveConfig({ cacheLife })).rejects.toThrow(message);
    }
  });

  it('checks the hosts', async () => {
    const resolved = await resolveConfig({
      hosts: { docs: ['docs.example.com', 'docs.localhost'], status: 'status.example.com' },
    });
    expect(resolved.server.hosts).toEqual({
      docs: ['docs.example.com', 'docs.localhost'],
      status: ['status.example.com'],
    });
    // A tree only middleware assigns
    expect((await resolveConfig({ hosts: { standalone: [] } })).server.hosts).toEqual({
      standalone: [],
    });
    const refusals: Array<[unknown, string]> = [
      [{ default: ['www.example.com'] }, 'hosts.default is not configured'],
      [{ Docs: ['docs.example.com'] }, 'it is the directory under src/app'],
      [{ docs: 'docs.example.com:8080' }, 'without a port'],
      [{ docs: ['docs.example.com'], help: ['docs.example.com'] }, 'is already one of hosts.docs'],
    ];
    for (const [hosts, message] of refusals) {
      await expect(resolveConfig({ hosts })).rejects.toThrow(message);
    }
  });

  it('checks the image settings', async () => {
    const resolved = await resolveConfig({
      images: {
        qualities: [60, 80],
        formats: ['image/avif', 'image/webp'],
        remotePatterns: [{ protocol: 'https', hostname: '**.example.com', pathname: '/media/**' }],
      },
    });
    expect(resolved.server.images).toMatchObject({
      deviceSizes: IMAGE_DEFAULTS.deviceSizes,
      qualities: [60, 80],
      formats: ['image/avif', 'image/webp'],
    });
    await expect(resolveConfig({ images: { formats: ['image/png'] } })).rejects.toThrow(
      'images.formats[0] must be "image/avif" or "image/webp"',
    );
    await expect(resolveConfig({ images: { qualities: [0] } })).rejects.toThrow(
      'images.qualities[0]',
    );
    await expect(
      resolveConfig({ images: { remotePatterns: [{ hostname: 'a.example', pathname: 'media' }] } }),
    ).rejects.toThrow('images.remotePatterns[0].pathname must start with /');
  });

  it('runs functions and normalises rules', async () => {
    const config = defineConfig({
      converters: { hex: { pattern: '[0-9a-f]+', type: 'integer' } },
      redirects: async () => [
        await Promise.resolve({ source: '/old', destination: '/new', permanent: true }),
        {
          source: '/legacy',
          destination: 'https://example.com/',
          statusCode: 301,
          has: [{ type: 'cookie', key: 'session' }],
        },
      ],
      rewrites: () => [{ source: '/docs/[...rest]', destination: '/help/[...rest]' }],
      headers: [{ source: '/', headers: [{ key: 'x-frame-options', value: 'DENY' }] }],
      environment: ['SESSION_SECRET'],
      server: { port: 4000 },
    });
    const { server } = await resolveConfig(config);
    expect(server.environment).toEqual(['SESSION_SECRET']);
    expect(server.converters).toEqual({ hex: { pattern: '[0-9a-f]+', rank: 30, type: 'integer' } });
    expect(server.redirects).toEqual([
      { source: '/old', destination: '/new', statusCode: 308, has: [], missing: [] },
      {
        source: '/legacy',
        destination: 'https://example.com/',
        statusCode: 301,
        has: [{ type: 'cookie', key: 'session' }],
        missing: [],
      },
    ]);
    expect(server.rewrites.afterFiles).toHaveLength(1);
    expect(server.rewrites.beforeFiles).toEqual([]);
    expect(server.headers[0]?.headers).toEqual([{ key: 'x-frame-options', value: 'DENY' }]);
    expect(server.server).toEqual({ port: 4000 });
  });

  it.each([
    [{ redirect: [] }, 'redirect is not a setting Spark knows'],
    [
      { redirects: [{ source: 'old', destination: '/new', permanent: true }] },
      'redirects[0].source',
    ],
    [{ redirects: [{ source: '/old', destination: '/new' }] }, 'must set permanent or statusCode'],
    [
      { redirects: [{ source: '/a', destination: '/b', statusCode: 200 }] },
      'redirects[0].statusCode',
    ],
    [
      { rewrites: { afterFiles: [{ source: '/a', destination: '/b', has: [{ type: 'ip' }] }] } },
      'rewrites.afterFiles[0].has[0].type',
    ],
    [{ converters: { int: { pattern: '[0-9]+' } } }, 'would replace a built-in converter'],
    [{ converters: { hex: { pattern: '[0-9a-f]+', rank: 95 } } }, 'converters.hex.rank'],
    [
      { headers: [{ source: '/', headers: [{ key: 'x-a', value: 'one\ntwo' }] }] },
      'headers[0].headers[0].value',
    ],
    [{ environment: 'SESSION_SECRET' }, 'environment must be a list'],
    [{ environment: ['session-secret'] }, 'environment[0]'],
    [{ server: { port: 70000 } }, 'server.port'],
    [{ middleware: [{ module: './auth.ts', matcher: [] }] }, 'middleware[0].matcher'],
    [{ middleware: [{ module: './auth.ts', matcher: 'account' }] }, 'middleware[0].matcher'],
  ])('rejects %j', async (config, message) => {
    await expect(resolveConfig(config)).rejects.toThrow(message);
  });

  it('normalises the middleware stack', async () => {
    const { middleware } = await resolveConfig({
      middleware: [
        './src/timing.ts',
        {
          module: './src/auth.ts',
          matcher: [
            '/account/[[...rest]]',
            { source: '/admin', has: [{ type: 'cookie', key: 'staff' }] },
          ],
        },
      ],
    });
    expect(middleware).toEqual([
      { module: './src/timing.ts', matcher: undefined },
      {
        module: './src/auth.ts',
        matcher: [
          { source: '/account/[[...rest]]', has: [], missing: [] },
          { source: '/admin', has: [{ type: 'cookie', key: 'staff' }], missing: [] },
        ],
      },
    ]);
  });

  it('names the function that failed', async () => {
    const failure = resolveConfig({
      redirects: () => {
        throw new Error('the database is down');
      },
    });
    await expect(failure).rejects.toBeInstanceOf(ConfigError);
    await expect(failure).rejects.toThrow('spark.config: redirects() failed');
  });
});
