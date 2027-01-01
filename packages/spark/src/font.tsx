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

// Self-hosted fonts. Describe a font with `localFont` (files of the
// application, paths relative to the calling file) or `googleFont` (files
// downloaded from Google Fonts while building and served by the application):
//
//   export const mona = localFont({ src: './mona.woff2', variable: '--font-mona' });
//   export const inter = googleFont('Inter', { subsets: ['latin'] });
//
// The `spark()` Vite plugin rewrites both calls into `defineFont` with the
// files as assets and a fallback face sized like the font. Use
// `mona.className` or `mona.variable` on an element. Fonts defined in server
// modules are added to every page's head; a client module renders
// `mona.styles` itself.

import { Fragment, type ReactNode } from 'react';

export type FontDisplay = 'auto' | 'block' | 'swap' | 'fallback' | 'optional';

export type LocalFontSource = { path: string; weight?: string | number; style?: string };

export type LocalFontOptions = {
  /** One file, or one per weight and style; relative to the calling file. */
  src: string | LocalFontSource[];
  /** The CSS custom property `variable` sets, such as `--font-mona`. */
  variable?: string;
  display?: FontDisplay;
  weight?: string | number;
  style?: string;
  /** Font families to fall back to, after the size-adjusted fallback face. */
  fallback?: string[];
  /** Load the files with high priority. Default true. */
  preload?: boolean;
  /**
   * The local font a fallback face is made from, sized to take the same room
   * as this font while it loads. Default `'Arial'`.
   */
  adjustFontFallback?: 'Arial' | 'Times New Roman' | false;
  /** Further `@font-face` descriptors, such as `font-feature-settings`. */
  declarations?: Array<{ prop: string; value: string }>;
};

export type GoogleFontOptions = {
  /** Weights to load, or `'variable'` (the default for variable fonts). */
  weight?: string | number | Array<string | number>;
  style?: 'normal' | 'italic' | Array<'normal' | 'italic'>;
  /** The subsets to preload, such as `['latin']`. Needed unless `preload` is false. */
  subsets?: string[];
  /** Further variable axes to load, such as `['opsz']`. */
  axes?: string[];
  variable?: string;
  display?: FontDisplay;
  fallback?: string[];
  preload?: boolean;
  /** Add a fallback face sized like the font: Times New Roman for serif families, Arial otherwise. Default true. */
  adjustFontFallback?: boolean;
};

/** One `@font-face` of a font. */
export type FontFaceDefinition = {
  url: string;
  format: string;
  weight?: string;
  style?: string;
  unicodeRange?: string;
  preload: boolean;
};

/** A `local()` face standing in for the font while it loads. */
export type FallbackFace = {
  local: string;
  sizeAdjust: string;
  ascentOverride: string;
  descentOverride: string;
  lineGapOverride: string;
};

/** A font as the build resolved it. */
export type FontDefinition = {
  id: string;
  faces: FontFaceDefinition[];
  display: FontDisplay;
  variable?: string;
  fallback: string[];
  fallbackFace?: FallbackFace;
  declarations: Array<{ prop: string; value: string }>;
  weight?: string;
  style?: string;
};

export type Font = {
  /** Sets `font-family` to this font. */
  className: string;
  /** Defines the CSS custom property named in the options. */
  variable: string;
  style: { fontFamily: string; fontWeight?: number | string; fontStyle?: string };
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

/** The `format()` of a font file, from its extension. */
export function fontFormat(path: string): string {
  const extension = path.split('?')[0]?.split('.').pop() ?? '';
  return { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' }[extension] ?? extension;
}

function descriptors(lines: Array<[string, string | undefined]>): string[] {
  return lines.flatMap(([name, value]) => (value === undefined ? [] : [`  ${name}: ${value};`]));
}

/** A font from its resolved definition; what `localFont` and `googleFont` become. */
export function defineFont(definition: FontDefinition): Font {
  const existing = registered.get(definition.id);
  if (existing !== undefined) return existing;

  const family = `__spark_font_${definition.id}`;
  const fallbackFamily = `${family}_fallback`;
  const stack = [
    `'${family}'`,
    ...(definition.fallbackFace === undefined ? [] : [`'${fallbackFamily}'`]),
    ...definition.fallback,
  ].join(', ');
  const faces = definition.faces.map((face) =>
    [
      '@font-face {',
      `  font-family: '${family}';`,
      `  src: url(${JSON.stringify(face.url)}) format('${face.format}');`,
      `  font-display: ${definition.display};`,
      ...descriptors([
        ['font-weight', face.weight],
        ['font-style', face.style],
        ['unicode-range', face.unicodeRange],
      ]),
      ...definition.declarations.map(({ prop, value }) => `  ${prop}: ${value};`),
      '}',
    ].join('\n'),
  );
  const fallbackFace = definition.fallbackFace;
  const className = `spark-font-${definition.id}`;
  const variableClass = `spark-font-${definition.id}-variable`;
  const classDeclarations = [
    `font-family: ${stack};`,
    ...(definition.weight === undefined ? [] : [`font-weight: ${definition.weight};`]),
    ...(definition.style === undefined ? [] : [`font-style: ${definition.style};`]),
  ].join(' ');
  const rules = [
    ...faces,
    ...(fallbackFace === undefined
      ? []
      : [
          [
            '@font-face {',
            `  font-family: '${fallbackFamily}';`,
            `  src: local(${JSON.stringify(fallbackFace.local)});`,
            `  size-adjust: ${fallbackFace.sizeAdjust};`,
            `  ascent-override: ${fallbackFace.ascentOverride};`,
            `  descent-override: ${fallbackFace.descentOverride};`,
            `  line-gap-override: ${fallbackFace.lineGapOverride};`,
            '}',
          ].join('\n'),
        ]),
    `.${className} { ${classDeclarations} }`,
    ...(definition.variable === undefined
      ? []
      : [`.${variableClass} { ${definition.variable}: ${stack}; }`]),
  ].join('\n');
  const weight = definition.weight;
  const font: Font = {
    className,
    variable: variableClass,
    style: {
      fontFamily: stack,
      ...(weight === undefined
        ? {}
        : { fontWeight: /^\d+$/.test(weight) ? Number(weight) : weight }),
      ...(definition.style === undefined ? {} : { fontStyle: definition.style }),
    },
    // Keyed, because every registered font's styles are rendered side by side
    styles: (
      <Fragment key={definition.id}>
        {definition.faces
          .filter((face) => face.preload)
          .map((face) => (
            <link
              key={face.url}
              rel="preload"
              as="font"
              href={face.url}
              type={`font/${face.format}`}
              crossOrigin=""
            />
          ))}
        <style href={`spark-font-${definition.id}`} precedence="spark-fonts">
          {rules}
        </style>
      </Fragment>
    ),
  };
  registered.set(definition.id, font);
  return font;
}

/** The weight and style a font class sets: those of its only face, or the options'. */
export function singleWeightAndStyle(
  faces: ReadonlyArray<{ weight?: string; style?: string }>,
  weight: string | undefined,
  style: string | undefined,
): { weight?: string; style?: string } {
  const weights = new Set(faces.map((face) => face.weight ?? weight));
  const styles = new Set(faces.map((face) => face.style ?? style));
  const [onlyWeight] = weights.size === 1 ? [...weights] : [weight];
  const [onlyStyle] = styles.size === 1 ? [...styles] : [style];
  return {
    ...(onlyWeight === undefined ? {} : { weight: onlyWeight }),
    ...(onlyStyle === undefined ? {} : { style: onlyStyle }),
  };
}

/**
 * A font from files of the application. Without the `spark()` Vite plugin
 * (in unit tests, say) the paths are used as URLs as they are and there is
 * no fallback face.
 */
export function localFont(options: LocalFontOptions): Font {
  const sources = typeof options.src === 'string' ? [{ path: options.src }] : options.src;
  const weight = options.weight === undefined ? undefined : String(options.weight);
  const faces = sources.map((source) => {
    const faceWeight = source.weight === undefined ? weight : String(source.weight);
    const faceStyle = source.style ?? options.style;
    return {
      url: source.path,
      format: fontFormat(source.path),
      ...(faceWeight === undefined ? {} : { weight: faceWeight }),
      ...(faceStyle === undefined ? {} : { style: faceStyle }),
      preload: options.preload !== false,
    };
  });
  return defineFont({
    id: fingerprint(JSON.stringify(options)),
    faces,
    display: options.display ?? 'swap',
    ...(options.variable === undefined ? {} : { variable: options.variable }),
    fallback: options.fallback ?? [],
    declarations: options.declarations ?? [],
    ...singleWeightAndStyle(faces, weight, options.style),
  });
}

/**
 * A font from Google Fonts, downloaded while building and served by the
 * application. Needs the `spark()` Vite plugin, which rewrites the call.
 */
export function googleFont(family: string, options?: GoogleFontOptions): Font {
  throw new Error(
    `googleFont('${family}', ${JSON.stringify(options ?? {})}) was not rewritten by the build; it needs the spark() Vite plugin and literal options`,
  );
}
