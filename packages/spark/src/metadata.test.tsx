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

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  MetadataFailure,
  renderMetadata,
  resolveMetadata,
  type MetadataLevel,
} from './metadata.js';

function level(
  key: string,
  module: MetadataLevel['module'],
  part: MetadataLevel['part'] = 'layout',
): MetadataLevel {
  return { key, part, module, props: {} };
}

describe('resolveMetadata', () => {
  it('applies the nearest template from above and lets later segments override', async () => {
    const { metadata } = await resolveMetadata([
      level('root', {
        metadata: {
          title: { template: '%s · Spark demo', default: 'Spark demo' },
          description: 'Root',
        },
      }),
      level('blog', { metadata: { title: { template: '%s · Blog', default: 'Blog' } } }),
      level(
        'post',
        { generateMetadata: () => ({ title: 'First post', description: 'About the first post' }) },
        'page',
      ),
    ]);
    expect(metadata).toEqual({ title: 'First post · Blog', description: 'About the first post' });
  });

  it('uses defaults, absolute titles and the parent metadata', async () => {
    const root = level('root', {
      metadata: { title: { template: '%s · Site', default: 'Site' }, keywords: ['a'] },
    });
    expect((await resolveMetadata([root])).metadata.title).toBe('Site');
    expect(
      (
        await resolveMetadata([
          root,
          level('page', { metadata: { title: { absolute: 'Exactly this' } } }, 'page'),
        ])
      ).metadata.title,
    ).toBe('Exactly this');
    const inherited = await resolveMetadata([
      root,
      level(
        'page',
        {
          generateMetadata: async (_props, parent) => ({
            keywords: [...((await parent).keywords as string[]), 'b'],
          }),
        },
        'page',
      ),
    ]);
    expect(inherited.metadata.keywords).toEqual(['a', 'b']);
  });

  it('names the segment whose generateMetadata failed', async () => {
    const failing = level(
      'post',
      {
        generateMetadata: () => {
          throw new Error('no such post');
        },
      },
      'page',
    );
    await expect(resolveMetadata([failing])).rejects.toBeInstanceOf(MetadataFailure);
    await expect(resolveMetadata([failing])).rejects.toMatchObject({
      level: { key: 'post', part: 'page' },
    });
  });
});

describe('renderMetadata', () => {
  it('renders the tags a page head needs', () => {
    const markup = renderToStaticMarkup(
      <>
        {renderMetadata(
          {
            title: 'Post · Blog',
            description: 'A post',
            robots: { index: false },
            alternates: { canonical: 'https://example.test/post' },
            openGraph: { images: 'https://example.test/cover.png' },
            icons: { icon: '/icon.svg' },
            manifest: '/manifest.webmanifest',
          },
          {
            width: 'device-width',
            initialScale: 1,
            themeColor: [{ color: '#fff', media: '(prefers-color-scheme: light)' }],
          },
        )}
      </>,
    );
    expect(markup).toContain('<title>Post · Blog</title>');
    expect(markup).toContain('<meta name="description" content="A post"/>');
    expect(markup).toContain('<meta name="robots" content="noindex, follow"/>');
    expect(markup).toContain('<link rel="canonical" href="https://example.test/post"/>');
    expect(markup).toContain('<meta property="og:title" content="Post · Blog"/>');
    expect(markup).toContain(
      '<meta property="og:image" content="https://example.test/cover.png"/>',
    );
    expect(markup).toContain('<link rel="icon" href="/icon.svg"/>');
    expect(markup).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1"/>',
    );
    expect(markup).toContain(
      '<meta name="theme-color" content="#fff" media="(prefers-color-scheme: light)"/>',
    );
  });
});
