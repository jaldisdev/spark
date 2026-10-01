//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

// Self-hosted fonts. Import the font files through the bundler, which hashes
// and serves them, and describe them here:
//
//   import monaRegular from './mona-regular.woff2';
//   export const mona = localFont({ src: [{ path: monaRegular, weight: '400' }], variable: '--font-mona' });
//
// Use `mona.className` or `mona.variable` on an element. Fonts defined in
// server modules are added to every page's head; a client module renders
// `mona.styles` itself.

import type { ReactNode } from 'react';

export type LocalFontSource = { path: string; weight?: string; style?: string };

export type LocalFontOptions = {
  src: string | LocalFontSource[];
  /** The CSS custom property `variable` sets, such as `--font-mona`. */
  variable?: string;
  display?: 'auto' | 'block' | 'swap' | 'fallback' | 'optional';
  weight?: string;
  style?: string;
  fallback?: string[];
  /** Load the first file with high priority. Default true. */
  preload?: boolean;
};

export type Font = {
  /** Sets `font-family` to this font. */
  className: string;
  /** Defines the CSS custom property named in the options. */
  variable: string;
  style: { fontFamily: string };
  /** The stylesheet and preload hints; React keeps one copy per page. */
  styles: ReactNode;
};

const registered = new Map<string, Font>();

/** Fonts defined in this module graph, for the server to add to pages. */
export function registeredFonts(): Font[] {
  return [...registered.values()];
}

/** A short, stable name derived from the font's definition. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function format(path: string): string {
  const extension = path.split('?')[0]?.split('.').pop() ?? '';
  return { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' }[extension] ?? extension;
}

export function localFont(options: LocalFontOptions): Font {
  const sources = typeof options.src === 'string' ? [{ path: options.src }] : options.src;
  const id = fingerprint(
    JSON.stringify([sources, options.weight, options.style, options.display, options.variable]),
  );
  const existing = registered.get(id);
  if (existing !== undefined) return existing;

  const family = `__spark_font_${id}`;
  const stack = [`'${family}'`, ...(options.fallback ?? [])].join(', ');
  const faces = sources.map((source) =>
    [
      '@font-face {',
      `  font-family: '${family}';`,
      `  src: url(${JSON.stringify(source.path)}) format('${format(source.path)}');`,
      `  font-display: ${options.display ?? 'swap'};`,
      ...((source.weight ?? options.weight)
        ? [`  font-weight: ${source.weight ?? options.weight ?? ''};`]
        : []),
      ...((source.style ?? options.style)
        ? [`  font-style: ${source.style ?? options.style ?? ''};`]
        : []),
      '}',
    ].join('\n'),
  );
  const className = `spark-font-${id}`;
  const variableClass = `spark-font-${id}-variable`;
  const rules = [
    ...faces,
    `.${className} { font-family: ${stack}; }`,
    ...(options.variable === undefined
      ? []
      : [`.${variableClass} { ${options.variable}: ${stack}; }`]),
  ].join('\n');
  const first = sources[0];
  const font: Font = {
    className,
    variable: variableClass,
    style: { fontFamily: stack },
    styles: (
      <>
        {options.preload !== false && first !== undefined ? (
          <link
            rel="preload"
            as="font"
            href={first.path}
            type={`font/${format(first.path)}`}
            crossOrigin=""
          />
        ) : null}
        <style href={`spark-font-${id}`} precedence="spark-fonts">
          {rules}
        </style>
      </>
    ),
  };
  registered.set(id, font);
  return font;
}
