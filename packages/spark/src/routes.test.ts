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

import {
  defineRoutes,
  flattenRoutes,
  intercept,
  group,
  host,
  href,
  route,
  routeRegistrySource,
  slot,
} from './routes.js';

describe('flattenRoutes', () => {
  it('lays declared routes out as the files a routes directory would hold', () => {
    const routes = defineRoutes([
      route('/legal/[document:slug]', {
        page: './views/legal.tsx',
        layout: './views/legal-layout.tsx',
      }),
      group('shop', { layout: './shop/layout.tsx' }, [
        route('/products', { page: './shop/products.tsx' }, [
          route('[id:int]', { page: './shop/product.tsx' }),
        ]),
        slot('cart', { default: './shop/cart-closed.tsx' }, [
          route('/cart', { page: './shop/cart.tsx' }),
        ]),
      ]),
      route('/api/ping', { route: './api/ping.ts' }),
    ]);

    const files = flattenRoutes(routes, (written) => `/project/src/${written.replace('./', '')}`);

    expect(files).toEqual([
      { path: 'legal/[document:slug]/page.tsx', module: '/project/src/views/legal.tsx' },
      { path: 'legal/[document:slug]/layout.tsx', module: '/project/src/views/legal-layout.tsx' },
      { path: '(shop)/layout.tsx', module: '/project/src/shop/layout.tsx' },
      { path: '(shop)/products/page.tsx', module: '/project/src/shop/products.tsx' },
      { path: '(shop)/products/[id:int]/page.tsx', module: '/project/src/shop/product.tsx' },
      { path: '(shop)/@cart/default.tsx', module: '/project/src/shop/cart-closed.tsx' },
      { path: '(shop)/@cart/cart/page.tsx', module: '/project/src/shop/cart.tsx' },
      { path: 'api/ping/route.ts', module: '/project/src/api/ping.ts' },
    ]);
  });

  it('lays an intercepting route out as the directory that intercepts its target', () => {
    const files = flattenRoutes(
      [
        route('/teams/[team]', { layout: './team.tsx' }, [
          slot('modal', { default: './closed.tsx' }, [
            intercept('/teams/[team]/members/[member]', { page: './member.tsx' }),
            intercept('/teams/[team]/settings', { page: './settings.tsx' }, [
              route('billing', { page: './billing.tsx' }),
            ]),
            intercept('/teams/other', { page: './other.tsx' }),
            intercept('/login', { page: './login.tsx' }),
          ]),
        ]),
      ],
      (written) => written,
    ).map((file) => file.path);
    expect(files).toEqual([
      'teams/[team]/layout.tsx',
      'teams/[team]/@modal/default.tsx',
      'teams/[team]/@modal/(.)members/[member]/page.tsx',
      'teams/[team]/@modal/(.)settings/page.tsx',
      'teams/[team]/@modal/(.)settings/billing/page.tsx',
      'teams/[team]/@modal/(..)other/page.tsx',
      'teams/[team]/@modal/(...)login/page.tsx',
    ]);
  });

  it('refuses an intercepting route outside a slot, or for its own layout', () => {
    expect(() =>
      flattenRoutes([intercept('/photos', { page: './photo.tsx' })], (written) => written),
    ).toThrow('must sit directly in a slot()');
    expect(() =>
      flattenRoutes(
        [route('/feed', {}, [slot('modal', {}, [intercept('/feed', { page: './feed.tsx' })])])],
        (written) => written,
      ),
    ).toThrow("cannot intercept its own layout's URL");
  });

  it('puts a root route at the top of the tree', () => {
    expect(flattenRoutes([route('/', { page: './home.tsx' })], (written) => written)).toEqual([
      { path: 'page.tsx', module: './home.tsx' },
    ]);
  });
});

describe('href', () => {
  it('fills parameters into a pattern', () => {
    expect(href('/blog/[id:int]', { id: 42 })).toBe('/blog/42');
    expect(href('/assets/localization/[language:slug].json', { language: 'de' })).toBe(
      '/assets/localization/de.json',
    );
    expect(href('/search/[term]', { term: 'a b/c' })).toBe('/search/a%20b%2Fc');
    expect(href('/docs/[...path]', { path: ['guide', 'café'] })).toBe('/docs/guide/caf%C3%A9');
    expect(href('/files/[[...path]]', {})).toBe('/files');
    expect(href('/')).toBe('/');
  });

  it('refuses missing parameters', () => {
    expect(() => href('/blog/[id:int]', {})).toThrow("'id' is missing");
    expect(() => href('/docs/[...path]', { path: [] })).toThrow('at least one segment');
  });
});

describe('routeRegistrySource', () => {
  it('declares a typed entry per page and route handler', () => {
    const source = routeRegistrySource([
      'layout.tsx',
      'page.tsx',
      'blog/[id:int]/page.tsx',
      '(shop)/products/[slug=slug]/page.tsx',
      '(shop)/@cart/cart/page.tsx',
      'docs/[[...path]]/page.tsx',
      'api/things/[id]/route.ts',
      'feed/@modal/(..)photo/[id]/page.tsx',
    ]);
    expect(source).toContain('    "/": Record<string, never>;');
    expect(source).toContain('    "/blog/[id:int]": { id: number };');
    expect(source).toContain('    "/products/[slug=slug]": { slug: string };');
    expect(source).toContain('    "/cart": Record<string, never>;');
    expect(source).toContain('    "/docs/[[...path]]": { path?: string[] };');
    expect(source).toContain('    "/api/things/[id]": { id: string };');
    expect(source).not.toContain('layout');
    expect(source).not.toContain('photo');
    expect(source).toContain(
      '  interface SlotRegistry {\n    "cart": true;\n    "modal": true;\n  }',
    );
  });
});

describe('host', () => {
  it('lays a host out as its tree, and everything else as the default one', () => {
    const files = flattenRoutes(
      [
        route('/', { layout: './layout.tsx', page: './home.tsx' }),
        host('docs', { layout: './docs/layout.tsx' }, [route('/', { page: './docs/home.tsx' })]),
      ],
      (written) => written,
      new Set(['docs']),
    );
    expect(files.map((file) => file.path)).toEqual([
      'default/layout.tsx',
      'default/page.tsx',
      'docs/layout.tsx',
      'docs/page.tsx',
    ]);
  });

  it('refuses hosts the configuration does not name, and hosts below the top', () => {
    expect(() => flattenRoutes([host('docs', {}, [])], (written) => written)).toThrow(
      'configures no hosts',
    );
    expect(() =>
      flattenRoutes([host('help', {}, [])], (written) => written, new Set(['docs'])),
    ).toThrow('configures only "docs"');
    expect(() =>
      flattenRoutes(
        [route('/a', {}, [host('docs', {}, [])])],
        (written) => written,
        new Set(['docs']),
      ),
    ).toThrow('can only be at the top level');
  });

  it('keeps the tree out of the URL patterns', () => {
    const source = routeRegistrySource(
      ['default/page.tsx', 'docs/page.tsx', 'docs/[...topic]/page.tsx'],
      new Set(),
      true,
    );
    expect(source).toContain('    "/": Record<string, never>;');
    expect(source).toContain('    "/[...topic]": { topic: string[] };');
    expect(source).not.toContain('/docs');
  });
});

describe('native routes in the registry', () => {
  it('lists route.rs files like other route handlers', () => {
    const source = routeRegistrySource(['api/sum/[a:int]/[b:int]/route.rs', 'page.tsx']);
    expect(source).toContain('"/api/sum/[a:int]/[b:int]": { a: number; b: number };');
  });
});
