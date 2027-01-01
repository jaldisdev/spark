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

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import {
  fallbackFace,
  fontMetrics,
  fonts,
  googleCssUrl,
  googleRequest,
  parseGoogleCss,
  type Fetcher,
  type GoogleFamily,
} from './font-loader.js';

const FIXTURES = fileURLToPath(new URL('../test/fixtures/fonts/', import.meta.url));
const LOBSTER = path.join(FIXTURES, 'lobster-latin.woff2');

/** A TrueType file with just the tables the metrics come from. */
function sfnt(): Uint8Array {
  const head = new DataView(new ArrayBuffer(54));
  head.setUint16(18, 1000);
  const hhea = new DataView(new ArrayBuffer(36));
  hhea.setInt16(4, 900);
  hhea.setInt16(6, -300);
  hhea.setInt16(8, 50);
  const os2 = new DataView(new ArrayBuffer(78));
  os2.setInt16(2, 500);
  const tables: Array<[string, DataView]> = [
    ['OS/2', os2],
    ['head', head],
    ['hhea', hhea],
  ];
  const header = 12 + tables.length * 16;
  const size = tables.reduce((total, [, table]) => total + table.byteLength, header);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(4, tables.length);
  let offset = header;
  tables.forEach(([tag, table], index) => {
    const record = 12 + index * 16;
    for (let position = 0; position < 4; position += 1) {
      view.setUint8(record + position, tag.charCodeAt(position));
    }
    view.setUint32(record + 8, offset);
    view.setUint32(record + 12, table.byteLength);
    bytes.set(new Uint8Array(table.buffer), offset);
    offset += table.byteLength;
  });
  return bytes;
}

/** The same tables as WOFF, compressed. */
function woff(font: Uint8Array): Uint8Array {
  const source = new DataView(font.buffer, font.byteOffset, font.byteLength);
  const count = source.getUint16(4);
  const chunks: Uint8Array[] = [];
  const records: Array<{ tag: number; offset: number; compressed: number; length: number }> = [];
  let offset = 44 + count * 20;
  for (let index = 0; index < count; index += 1) {
    const record = 12 + index * 16;
    const start = source.getUint32(record + 8);
    const length = source.getUint32(record + 12);
    const compressed = new Uint8Array(deflateSync(font.subarray(start, start + length)));
    records.push({ tag: source.getUint32(record), offset, compressed: compressed.length, length });
    chunks.push(compressed);
    offset += compressed.length;
  }
  const bytes = new Uint8Array(offset);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x774f4646);
  view.setUint16(12, count);
  records.forEach((record, index) => {
    const at = 44 + index * 20;
    view.setUint32(at, record.tag);
    view.setUint32(at + 4, record.offset);
    view.setUint32(at + 8, record.compressed);
    view.setUint32(at + 12, record.length);
  });
  let position = 44 + count * 20;
  for (const chunk of chunks) {
    bytes.set(chunk, position);
    position += chunk.length;
  }
  return bytes;
}

describe('fontMetrics', () => {
  it('reads TrueType and WOFF files', () => {
    const expected = {
      unitsPerEm: 1000,
      ascent: 900,
      descent: -300,
      lineGap: 50,
      averageWidth: 500,
    };
    expect(fontMetrics(sfnt())).toEqual(expected);
    expect(fontMetrics(woff(sfnt()))).toEqual(expected);
  });

  it('reads WOFF2 files, measuring the width of running text', async () => {
    const metrics = fontMetrics(await readFile(LOBSTER));
    expect(metrics.unitsPerEm).toBe(1000);
    expect(metrics.ascent).toBeGreaterThan(0);
    expect(metrics.descent).toBeLessThan(0);
    expect(metrics.averageWidth).toBeGreaterThan(200);
    expect(metrics.averageWidth).toBeLessThan(600);
  });

  it('refuses what is not a font', () => {
    expect(() => fontMetrics(new TextEncoder().encode('not a font at all'))).toThrow(
      'not a font file',
    );
  });
});

describe('fallbackFace', () => {
  it('scales the fallback to the font’s width and spreads its vertical metrics', () => {
    const face = fallbackFace(
      { unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, averageWidth: 900.01 },
      'Arial',
    );
    expect(face).toEqual({
      local: 'Arial',
      sizeAdjust: '100.00%',
      ascentOverride: '90.53%',
      descentOverride: '21.19%',
      lineGapOverride: '3.27%',
    });
  });
});

const INTER: GoogleFamily = {
  family: 'Inter',
  category: 'Sans Serif',
  subsets: ['latin', 'latin-ext', 'cyrillic'],
  fonts: ['100', '400', '700', '900', '400i', '700i'],
  axes: [
    { tag: 'opsz', min: 14, max: 32 },
    { tag: 'wght', min: 100, max: 900 },
  ],
};

describe('googleRequest', () => {
  it('loads variable fonts whole unless weights are given', () => {
    const request = googleRequest(INTER, { subsets: ['latin'] });
    expect(googleCssUrl(request)).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap',
    );
    expect(request.weight).toBeUndefined();
    expect(
      googleCssUrl(
        googleRequest(INTER, { subsets: ['latin'], axes: ['opsz'], style: ['italic', 'normal'] }),
      ),
    ).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap',
    );
  });

  it('orders weights and names a single one for the class', () => {
    const request = googleRequest(INTER, {
      weight: [700, '400'],
      subsets: ['latin'],
      display: 'optional',
    });
    expect(googleCssUrl(request)).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=optional',
    );
    expect(googleRequest(INTER, { weight: 450, preload: false }).weight).toBe('450');
  });

  it('explains what the family does not offer', () => {
    const lobster: GoogleFamily = { ...INTER, family: 'Lobster', fonts: ['400'], axes: [] };
    expect(googleRequest(lobster, { subsets: ['latin'] }).weights).toEqual(['400']);
    expect(() => googleRequest(lobster, { weight: 700, subsets: ['latin'] })).toThrow(
      "googleFont('Lobster') has no weight 700; it has 400",
    );
    expect(() => googleRequest(lobster, { style: 'italic', subsets: ['latin'] })).toThrow(
      'no italic',
    );
    expect(() => googleRequest(INTER, { subsets: ['klingon'] })).toThrow("no subset 'klingon'");
    expect(() => googleRequest(INTER, {})).toThrow('needs the subsets to preload');
    expect(() => googleRequest(INTER, { subsets: ['latin'], axes: ['slnt'] })).toThrow(
      "no axis 'slnt' to add; it has opsz",
    );
  });
});

describe('parseGoogleCss', () => {
  it('keeps each face with its subset and unicode range', () => {
    const css = `/* latin-ext */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/inter/v1/ext.woff2) format('woff2');
  unicode-range: U+0100-02BA;
}
/* latin */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 100 900;
  src: url(https://fonts.gstatic.com/s/inter/v1/latin.woff2) format('woff2');
  unicode-range: U+0000-00FF, U+2122;
}`;
    expect(parseGoogleCss(css)).toEqual([
      {
        subset: 'latin-ext',
        url: 'https://fonts.gstatic.com/s/inter/v1/ext.woff2',
        weight: '100 900',
        style: 'normal',
        unicodeRange: 'U+0100-02BA',
      },
      {
        subset: 'latin',
        url: 'https://fonts.gstatic.com/s/inter/v1/latin.woff2',
        weight: '100 900',
        style: 'normal',
        unicodeRange: 'U+0000-00FF, U+2122',
      },
    ]);
  });
});

type TransformResult = { code: string } | null;

/** Run the plugin's transform the way Vite would, with the hooks it uses. */
async function transform(
  code: string,
  id: string,
  fetcher?: Fetcher,
): Promise<{ result: TransformResult; watched: string[] }> {
  const cacheDirectory = await mkdtemp(path.join(tmpdir(), 'spark-fonts-'));
  const plugin = fonts({ cacheDirectory, ...(fetcher === undefined ? {} : { fetcher }) });
  const watched: string[] = [];
  const context = {
    resolve: (specifier: string, importer: string) =>
      Promise.resolve({ id: path.resolve(path.dirname(importer), specifier.split('?')[0] ?? '') }),
    addWatchFile: (file: string) => watched.push(file),
    error: (message: string) => {
      throw new Error(message);
    },
  };
  const hook = plugin.transform;
  if (typeof hook !== 'function') throw new Error('the plugin has no transform function');
  // The hook only uses the three context methods given here and no options.
  const result = (await hook.call(context as never, code, id, {} as never)) as TransformResult;
  return { result, watched };
}

describe('the fonts plugin', () => {
  it('turns relative paths into asset imports and adds a fallback face', async () => {
    const id = path.join(FIXTURES, 'font.js');
    const { result, watched } = await transform(
      `import { localFont } from '@jaldis/spark/font';
export const lobster = localFont({
  src: [{ path: './lobster-latin.woff2', weight: 400 }],
  variable: '--font-lobster',
  declarations: [{ prop: 'font-feature-settings', value: '"liga" 1' }],
});`,
      id,
    );
    const code = result?.code ?? '';
    expect(code).toContain(`import __spark_font_file_0 from "./lobster-latin.woff2?url";`);
    expect(code).toContain('"url":__spark_font_file_0');
    expect(code).toContain('"fallbackFace":{"local":"Arial"');
    expect(code).toContain('"weight":"400"');
    expect(code).toContain('"prop":"font-feature-settings"');
    expect(code).not.toContain('localFont(');
    expect(watched).toEqual([LOBSTER]);
  });

  it('accepts imported files and leaves other modules alone', async () => {
    const id = path.join(FIXTURES, 'font.js');
    const { result } = await transform(
      `import lobsterFile from './lobster-latin.woff2';
import { localFont as font } from '@jaldis/spark/font';
export const lobster = font({ src: lobsterFile, adjustFontFallback: false });`,
      id,
    );
    expect(result?.code).toContain('"url":lobsterFile');
    expect(result?.code).not.toContain('fallbackFace');
    expect((await transform(`export const unrelated = 1;`, id)).result).toBeNull();
  });

  it('refuses options it cannot read', async () => {
    await expect(
      transform(
        `import { localFont } from '@jaldis/spark/font';
const name = './lobster-latin.woff2';
export const lobster = localFont({ src: name });`,
        path.join(FIXTURES, 'font.js'),
      ),
    ).rejects.toThrow('must be written out as literals');
  });

  it('downloads Google Fonts and preloads only the subsets asked for', async () => {
    const lobster = await readFile(LOBSTER);
    const requested: string[] = [];
    const fetcher: Fetcher = (url) => {
      requested.push(url);
      if (url.startsWith('https://fonts.google.com/metadata/fonts')) {
        return Promise.resolve(
          Response.json({
            familyMetadataList: [
              {
                family: 'Lobster',
                category: 'Display',
                subsets: ['menu', 'latin', 'latin-ext'],
                fonts: { '400': {} },
                axes: [],
              },
            ],
          }),
        );
      }
      if (url.startsWith('https://fonts.googleapis.com/css2')) {
        return Promise.resolve(
          new Response(`/* latin-ext */
@font-face { font-family: 'Lobster'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/lobster/ext.woff2) format('woff2'); unicode-range: U+0100-02BA; }
/* latin */
@font-face { font-family: 'Lobster'; font-style: normal; font-weight: 400; src: url(https://fonts.gstatic.com/lobster/latin.woff2) format('woff2'); unicode-range: U+0000-00FF; }`),
        );
      }
      return Promise.resolve(new Response(lobster));
    };
    const directory = await mkdtemp(path.join(tmpdir(), 'spark-app-'));
    const id = path.join(directory, 'fonts.js');
    await writeFile(id, '');
    const { result } = await transform(
      `import { googleFont } from '@jaldis/spark/font';
export const lobster = googleFont('Lobster', { subsets: ['latin'], variable: '--font-lobster' });`,
      id,
      fetcher,
    );
    const code = result?.code ?? '';
    expect(requested).toContain(
      'https://fonts.googleapis.com/css2?family=Lobster:wght@400&display=swap',
    );
    expect(code).toMatch(/import __spark_font_file_0 from ".*\/lobster-[0-9a-f]{8}\.woff2\?url";/);
    expect(code).toContain('"unicodeRange":"U+0000-00FF","preload":true');
    expect(code).toContain('"unicodeRange":"U+0100-02BA","preload":false');
    expect(code).toContain('"fallbackFace":{"local":"Arial"');
    expect(code).toContain('"weight":"400","style":"normal"');
  });
});
