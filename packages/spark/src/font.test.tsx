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

import { localFont, registeredFonts } from './font.js';

describe('localFont', () => {
  it('builds font faces, a class and a variable, and registers the font once', () => {
    const options = {
      src: [
        { path: '/assets/mona-regular-1a2b.woff2', weight: '400' },
        { path: '/assets/mona-bold-3c4d.woff2', weight: '700' },
      ],
      variable: '--font-mona',
      fallback: ['system-ui', 'sans-serif'],
    };
    const mona = localFont(options);
    expect(localFont(options)).toBe(mona);
    expect(registeredFonts()).toContain(mona);

    const family = mona.style.fontFamily;
    expect(family).toMatch(/^'__spark_font_[a-z0-9]+', system-ui, sans-serif$/);
    const markup = renderToStaticMarkup(<>{mona.styles}</>);
    expect(markup).toContain(
      '<link rel="preload" as="font" href="/assets/mona-regular-1a2b.woff2" type="font/woff2" crossorigin=""/>',
    );
    expect(markup).toContain(`src: url("/assets/mona-bold-3c4d.woff2") format('woff2');`);
    expect(markup).toContain('font-weight: 700;');
    expect(markup).toContain(`.${mona.className} { font-family: `);
    expect(markup).toContain(`.${mona.variable} { --font-mona: `);
  });
});
