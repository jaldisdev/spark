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

import { mergePayload, routerState, withBasePath, type SegmentPayload } from './payload.js';

const projects: SegmentPayload = {
  key: ':',
  element: 'root layout',
  outlets: {
    children: {
      kind: 'segment',
      segment: {
        key: '(workspace):(workspace)',
        element: 'workspace layout',
        outlets: {
          children: {
            kind: 'segment',
            segment: { key: 'projects:projects', element: 'projects page', outlets: {} },
          },
          console: { kind: 'default', key: 'default:console', element: 'console closed' },
        },
      },
    },
  },
};

describe('routerState', () => {
  it('lists the segments on screen, outlet by outlet', () => {
    expect(routerState(projects)).toEqual({
      key: ':',
      outlets: {
        children: {
          key: '(workspace):(workspace)',
          outlets: { children: { key: 'projects:projects', outlets: {} } },
        },
      },
    });
  });
});

describe('mergePayload', () => {
  it('reuses layouts the server left out and keeps outlets marked keep', () => {
    const navigation: SegmentPayload = {
      key: ':',
      outlets: {
        children: {
          kind: 'segment',
          segment: {
            key: '(workspace):(workspace)',
            outlets: {
              children: { kind: 'keep' },
              console: {
                kind: 'segment',
                segment: { key: 'cockpit:billing', element: 'billing pane', outlets: {} },
              },
            },
          },
        },
      },
    };

    expect(mergePayload(projects, navigation)).toEqual({
      key: ':',
      element: 'root layout',
      outlets: {
        children: {
          kind: 'segment',
          segment: {
            key: '(workspace):(workspace)',
            element: 'workspace layout',
            outlets: {
              children: {
                kind: 'segment',
                segment: { key: 'projects:projects', element: 'projects page', outlets: {} },
              },
              console: {
                kind: 'segment',
                segment: { key: 'cockpit:billing', element: 'billing pane', outlets: {} },
              },
            },
          },
        },
      },
    });
  });

  it('does not reuse a segment whose key changed', () => {
    const merged = mergePayload(projects, {
      key: 'other',
      outlets: { children: { kind: 'keep' } },
    });
    expect(merged).toEqual({ key: 'other', outlets: { children: { kind: 'empty' } } });
  });
});

describe('withBasePath', () => {
  it("puts the base path in front of the application's paths", () => {
    expect(withBasePath('/pricing?plan=team#faq', '/docs')).toBe('/docs/pricing?plan=team#faq');
    expect(withBasePath('/', '/docs')).toBe('/docs');
    expect(withBasePath('/?q=1', '/docs')).toBe('/docs?q=1');
    expect(withBasePath('/#top', '/docs')).toBe('/docs#top');
  });

  it('leaves everything but a path as it is', () => {
    for (const href of [
      '?page=2',
      '#top',
      'pricing',
      '//cdn.example/a.js',
      'https://example.com/',
    ]) {
      expect(withBasePath(href, '/docs')).toBe(href);
    }
    expect(withBasePath('/pricing', '')).toBe('/pricing');
  });
});
