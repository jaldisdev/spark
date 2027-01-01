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

import { Image, srcsetWidths } from './image.js';
import { imageSize } from './image-imports.js';

describe('srcsetWidths', () => {
  it('offers one and two times a fixed width', () => {
    expect(srcsetWidths(100, undefined)).toEqual({ widths: [128, 256], kind: 'x' });
    expect(srcsetWidths(5000, undefined)).toEqual({ widths: [3840], kind: 'x' });
  });

  it('offers what a share of the viewport needs', () => {
    expect(srcsetWidths(undefined, '50vw').widths[0]).toBe(384);
    expect(srcsetWidths(undefined, '(max-width: 768px) 100vw, 33vw').widths[0]).toBe(256);
    expect(srcsetWidths(undefined, '400px').widths[0]).toBe(32);
  });
});

describe('Image', () => {
  it('points the srcset at the image endpoint', () => {
    const markup = renderToStaticMarkup(
      <Image src="/assets/hero.jpg" alt="A hero" width={100} height={50} />,
    );
    expect(markup).toContain(
      'srcSet="/_spark/image?url=%2Fassets%2Fhero.jpg&amp;w=128&amp;q=75 1x, /_spark/image?url=%2Fassets%2Fhero.jpg&amp;w=256&amp;q=75 2x"',
    );
    expect(markup).toContain('src="/_spark/image?url=%2Fassets%2Fhero.jpg&amp;w=256&amp;q=75"');
    expect(markup).toContain('loading="lazy"');
    expect(markup).toContain('width="100"');
  });

  it('takes size and source from a static import, and fills a parent', () => {
    const picture = { src: '/assets/picture.png', width: 800, height: 600 };
    expect(renderToStaticMarkup(<Image src={picture} alt="" />)).toContain('height="600"');
    const filled = renderToStaticMarkup(<Image src={picture} alt="" fill priority />);
    expect(filled).toContain('sizes="100vw"');
    expect(filled).toContain('position:absolute');
    expect(filled).toContain('loading="eager"');
    expect(filled).not.toContain('width=');
  });

  it('leaves vector and unoptimized images alone and uses loaders', () => {
    expect(renderToStaticMarkup(<Image src="/logo.svg" alt="" width={10} height={10} />)).toContain(
      'src="/logo.svg"',
    );
    const loaded = renderToStaticMarkup(
      <Image
        src="photo-1"
        alt=""
        width={100}
        height={100}
        quality={80}
        loader={({ src, width, quality }) =>
          `https://cdn.example/${src}-${String(width)}-${String(quality)}.webp`
        }
      />,
    );
    expect(loaded).toContain('https://cdn.example/photo-1-128-80.webp 1x');
  });

  it('shows a blurred preview and refuses missing sizes', () => {
    const blurred = renderToStaticMarkup(
      <Image src={{ src: '/a.jpg', width: 10, height: 10 }} alt="" placeholder="blur" />,
    );
    expect(blurred).toContain(
      'background-image:url(&quot;/_spark/image?url=%2Fa.jpg&amp;w=32&amp;q=75&quot;)',
    );
    expect(() => renderToStaticMarkup(<Image src="/a.jpg" alt="" />)).toThrow(
      'needs width and height',
    );
  });
});

describe('imageSize', () => {
  it('reads PNG, GIF and SVG sizes', () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47]);
    new DataView(png.buffer).setUint32(16, 640);
    new DataView(png.buffer).setUint32(20, 480);
    expect(imageSize(png)).toEqual({ width: 640, height: 480 });
    const gif = new Uint8Array(10);
    gif.set([0x47, 0x49, 0x46, 0x38]);
    new DataView(gif.buffer).setUint16(6, 30, true);
    new DataView(gif.buffer).setUint16(8, 20, true);
    expect(imageSize(gif)).toEqual({ width: 30, height: 20 });
    const svg = new TextEncoder().encode('<svg xmlns="" viewBox="0 0 24 12"></svg>');
    expect(imageSize(svg)).toEqual({ width: 24, height: 12 });
    expect(imageSize(new TextEncoder().encode('not an image'))).toBeUndefined();
  });
});
