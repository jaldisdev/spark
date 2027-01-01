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

// Fonts at build time. Calls of `localFont` and `googleFont` are rewritten
// into `defineFont` with everything resolved: font files become assets, Google
// Fonts are downloaded into the build cache, and a fallback face is sized
// from the font's own metrics so text keeps its place while the font loads.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { brotliDecompressSync, inflateSync } from 'node:zlib';

import MagicString from 'magic-string';
import { parseSync, type Plugin } from 'vite';

import {
  fontFormat,
  singleWeightAndStyle,
  type FallbackFace,
  type FontDefinition,
  type FontDisplay,
} from './font.js';

const FONT_MODULE = '@jaldis/spark/font';

// ---------------------------------------------------------------------------
// Font metrics

/** What sizing a fallback face needs, in font units. */
export type FontMetrics = {
  unitsPerEm: number;
  ascent: number;
  descent: number;
  lineGap: number;
  /** The advance of an average character of English text. */
  averageWidth: number;
};

export class FontFormatError extends Error {
  override name = 'FontFormatError';
}

// How often letters and spaces occur in English text, in percent: the
// average width of a font is weighted by them, so fonts compare by the room
// running text takes rather than by their glyph inventory.
const LETTER_FREQUENCIES: ReadonlyArray<[string, number]> = [
  [' ', 18.3],
  ['a', 6.5],
  ['b', 1.3],
  ['c', 2.2],
  ['d', 3.3],
  ['e', 10.2],
  ['f', 2.0],
  ['g', 1.6],
  ['h', 5.0],
  ['i', 5.7],
  ['j', 0.1],
  ['k', 0.6],
  ['l', 3.3],
  ['m', 2.0],
  ['n', 5.7],
  ['o', 6.2],
  ['p', 1.5],
  ['q', 0.1],
  ['r', 5.0],
  ['s', 5.3],
  ['t', 7.5],
  ['u', 2.3],
  ['v', 0.8],
  ['w', 1.7],
  ['x', 0.1],
  ['y', 1.4],
  ['z', 0.1],
];

// The tags WOFF2 refers to by index, in the order the format defines them.
const WOFF2_TAGS = [
  'cmap',
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cvt ',
  'fpgm',
  'glyf',
  'loca',
  'prep',
  'CFF ',
  'VORG',
  'EBDT',
  'EBLC',
  'gasp',
  'hdmx',
  'kern',
  'LTSH',
  'PCLT',
  'VDMX',
  'vhea',
  'vmtx',
  'BASE',
  'GDEF',
  'GPOS',
  'GSUB',
  'EBSC',
  'JSTF',
  'MATH',
  'CBDT',
  'CBLC',
  'COLR',
  'CPAL',
  'SVG ',
  'sbix',
  'acnt',
  'avar',
  'bdat',
  'bloc',
  'bsln',
  'cvar',
  'fdsc',
  'feat',
  'fmtx',
  'fvar',
  'gvar',
  'hsty',
  'just',
  'lcar',
  'mort',
  'morx',
  'opbd',
  'prop',
  'trak',
  'Zapf',
  'Silf',
  'Glat',
  'Gloc',
  'Feat',
  'Sill',
];

type Table = { view: DataView; transformed: boolean };

function viewOf(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): DataView {
  if (offset < 0 || length < 0 || offset + length > bytes.byteLength) {
    throw new FontFormatError('a table lies outside the file');
  }
  return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
}

function tagAt(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function sfntTables(bytes: Uint8Array): Map<string, Table> {
  const view = viewOf(bytes);
  const tables = new Map<string, Table>();
  for (let index = 0; index < view.getUint16(4); index += 1) {
    const record = 12 + index * 16;
    tables.set(tagAt(view, record), {
      view: viewOf(bytes, view.getUint32(record + 8), view.getUint32(record + 12)),
      transformed: false,
    });
  }
  return tables;
}

function woffTables(bytes: Uint8Array): Map<string, Table> {
  const view = viewOf(bytes);
  const tables = new Map<string, Table>();
  for (let index = 0; index < view.getUint16(12); index += 1) {
    const record = 44 + index * 20;
    const offset = view.getUint32(record + 4);
    const compressedLength = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    const stored = bytes.subarray(offset, offset + compressedLength);
    const data = compressedLength < length ? new Uint8Array(inflateSync(stored)) : stored;
    tables.set(tagAt(view, record), { view: viewOf(data), transformed: false });
  }
  return tables;
}

function woff2Tables(bytes: Uint8Array): Map<string, Table> {
  const view = viewOf(bytes);
  if (tagAt(view, 4) === 'ttcf') throw new FontFormatError('font collections are not supported');
  let cursor = 48;
  const base128 = (): number => {
    let value = 0;
    for (let index = 0; index < 5; index += 1) {
      const byte = view.getUint8(cursor);
      cursor += 1;
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    throw new FontFormatError('a length in the table directory is too long');
  };
  const entries: Array<{ tag: string; length: number; transformed: boolean }> = [];
  for (let index = 0; index < view.getUint16(12); index += 1) {
    const flags = view.getUint8(cursor);
    cursor += 1;
    let tag: string | undefined;
    if ((flags & 0x3f) === 0x3f) {
      tag = tagAt(view, cursor);
      cursor += 4;
    } else {
      tag = WOFF2_TAGS[flags & 0x3f];
    }
    if (tag === undefined) throw new FontFormatError('the table directory names an unknown table');
    const version = flags >> 6;
    const original = base128();
    // `glyf` and `loca` are transformed unless they say otherwise; every
    // other table only when it says so.
    const transformed = tag === 'glyf' || tag === 'loca' ? version === 0 : version !== 0;
    entries.push({ tag, length: transformed ? base128() : original, transformed });
  }
  const data = new Uint8Array(
    brotliDecompressSync(bytes.subarray(cursor, cursor + view.getUint32(20))),
  );
  const tables = new Map<string, Table>();
  let position = 0;
  for (const entry of entries) {
    tables.set(entry.tag, {
      view: viewOf(data, position, entry.length),
      transformed: entry.transformed,
    });
    position += entry.length;
  }
  return tables;
}

function glyphLookup(cmap: DataView): ((code: number) => number) | undefined {
  const candidates: Array<{ offset: number; format: number }> = [];
  for (let index = 0; index < cmap.getUint16(2); index += 1) {
    const record = 4 + index * 8;
    const platform = cmap.getUint16(record);
    const encoding = cmap.getUint16(record + 2);
    const offset = cmap.getUint32(record + 4);
    if (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) {
      candidates.push({ offset, format: cmap.getUint16(offset) });
    }
  }
  const segmented = candidates.find((candidate) => candidate.format === 12);
  if (segmented !== undefined) {
    const start = segmented.offset;
    const groups = cmap.getUint32(start + 12);
    return (code) => {
      for (let index = 0; index < groups; index += 1) {
        const group = start + 16 + index * 12;
        const first = cmap.getUint32(group);
        if (code >= first && code <= cmap.getUint32(group + 4)) {
          return cmap.getUint32(group + 8) + code - first;
        }
      }
      return 0;
    };
  }
  const mapped = candidates.find((candidate) => candidate.format === 4);
  if (mapped === undefined) return undefined;
  const start = mapped.offset;
  const doubleSegments = cmap.getUint16(start + 6);
  const ends = start + 14;
  const starts = ends + doubleSegments + 2;
  const deltas = starts + doubleSegments;
  const rangeOffsets = deltas + doubleSegments;
  return (code) => {
    for (let segment = 0; segment < doubleSegments; segment += 2) {
      if (cmap.getUint16(ends + segment) < code) continue;
      const first = cmap.getUint16(starts + segment);
      if (first > code) return 0;
      const delta = cmap.getUint16(deltas + segment);
      const rangeOffset = cmap.getUint16(rangeOffsets + segment);
      if (rangeOffset === 0) return (code + delta) & 0xffff;
      const glyph = cmap.getUint16(rangeOffsets + segment + rangeOffset + 2 * (code - first));
      return glyph === 0 ? 0 : (glyph + delta) & 0xffff;
    }
    return 0;
  };
}

function averageWidth(tables: Map<string, Table>, hhea: DataView): number | undefined {
  const cmap = tables.get('cmap');
  const hmtx = tables.get('hmtx');
  if (cmap === undefined || hmtx === undefined) return undefined;
  const glyphOf = glyphLookup(cmap.view);
  if (glyphOf === undefined) return undefined;
  const metricsCount = hhea.getUint16(34);
  // A transformed `hmtx` (WOFF2) starts with a flags byte and keeps the
  // advances, without the side bearings between them.
  const advanceOf = (glyph: number): number => {
    const index = Math.min(glyph, metricsCount - 1);
    return hmtx.transformed ? hmtx.view.getUint16(1 + index * 2) : hmtx.view.getUint16(index * 4);
  };
  let total = 0;
  let weights = 0;
  for (const [character, frequency] of LETTER_FREQUENCIES) {
    const glyph = glyphOf(character.charCodeAt(0));
    if (glyph === 0) continue;
    total += advanceOf(glyph) * frequency;
    weights += frequency;
  }
  return weights === 0 ? undefined : total / weights;
}

/** The metrics of a TrueType, OpenType, WOFF or WOFF2 font. */
export function fontMetrics(bytes: Uint8Array): FontMetrics {
  try {
    const signature = tagAt(viewOf(bytes), 0);
    const tables =
      signature === 'wOF2'
        ? woff2Tables(bytes)
        : signature === 'wOFF'
          ? woffTables(bytes)
          : signature === '\u0000\u0001\u0000\u0000' || signature === 'true' || signature === 'OTTO'
            ? sfntTables(bytes)
            : undefined;
    if (tables === undefined) throw new FontFormatError('this is not a font file');
    const head = tables.get('head')?.view;
    const hhea = tables.get('hhea')?.view;
    const os2 = tables.get('OS/2')?.view;
    if (head === undefined || hhea === undefined) {
      throw new FontFormatError('the font has no head or hhea table');
    }
    // USE_TYPO_METRICS asks for the typographic metrics instead of hhea's.
    const typographic =
      os2 !== undefined && os2.byteLength >= 74 && (os2.getUint16(62) & 0x80) !== 0;
    const width = averageWidth(tables, hhea) ?? os2?.getInt16(2);
    if (width === undefined) throw new FontFormatError('the font has no character widths');
    return {
      unitsPerEm: head.getUint16(18),
      ascent: typographic ? os2.getInt16(68) : hhea.getInt16(4),
      descent: typographic ? os2.getInt16(70) : hhea.getInt16(6),
      lineGap: typographic ? os2.getInt16(72) : hhea.getInt16(8),
      averageWidth: width,
    };
  } catch (error) {
    if (error instanceof FontFormatError) throw error;
    throw new FontFormatError('the font file is damaged', { cause: error });
  }
}

// Measured with `fontMetrics` from the fonts macOS ships.
const FALLBACK_METRICS: Record<'Arial' | 'Times New Roman', FontMetrics> = {
  Arial: { unitsPerEm: 2048, ascent: 1854, descent: -434, lineGap: 67, averageWidth: 900.01 },
  'Times New Roman': {
    unitsPerEm: 2048,
    ascent: 1825,
    descent: -443,
    lineGap: 87,
    averageWidth: 815.65,
  },
};

function percent(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

/** A local fallback face scaled to take the room `metrics` describe. */
export function fallbackFace(
  metrics: FontMetrics,
  local: 'Arial' | 'Times New Roman',
): FallbackFace {
  const fallback = FALLBACK_METRICS[local];
  const sizeAdjust =
    metrics.averageWidth / metrics.unitsPerEm / (fallback.averageWidth / fallback.unitsPerEm);
  const scaled = (value: number): string =>
    percent(Math.abs(value) / metrics.unitsPerEm / sizeAdjust);
  return {
    local,
    sizeAdjust: percent(sizeAdjust),
    ascentOverride: scaled(metrics.ascent),
    descentOverride: scaled(metrics.descent),
    lineGapOverride: scaled(metrics.lineGap),
  };
}

/** The face a fallback is sized from: the one closest to regular weight, upright. */
function regularFace<T extends { weight?: string; style?: string }>(
  faces: readonly T[],
): T | undefined {
  const distance = (face: T): number => {
    const weight = Number.parseInt(face.weight ?? '400', 10);
    return (
      Math.abs((Number.isNaN(weight) ? 400 : weight) - 400) + (face.style === 'italic' ? 1000 : 0)
    );
  };
  return [...faces].sort((left, right) => distance(left) - distance(right))[0];
}

// ---------------------------------------------------------------------------
// Google Fonts

export type GoogleFamily = {
  family: string;
  category: string;
  subsets: string[];
  /** Available instances, such as `400` and `700i`. */
  fonts: string[];
  axes: Array<{ tag: string; min: number; max: number }>;
};

export type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const GOOGLE_METADATA = 'https://fonts.google.com/metadata/fonts';
const GOOGLE_CSS = 'https://fonts.googleapis.com/css2';
// Google serves WOFF2 only to browsers it knows can read it.
const BROWSER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** The families of Google's metadata, read defensively: it is not ours. */
export function parseGoogleMetadata(json: unknown): Map<string, GoogleFamily> {
  const families = new Map<string, GoogleFamily>();
  const list = isRecord(json) ? json['familyMetadataList'] : undefined;
  if (!Array.isArray(list)) throw new Error('Google Fonts metadata has no family list');
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry['family'] !== 'string') continue;
    const fonts = entry['fonts'];
    const axes = Array.isArray(entry['axes']) ? entry['axes'] : [];
    families.set(entry['family'], {
      family: entry['family'],
      category: typeof entry['category'] === 'string' ? entry['category'] : '',
      subsets: stringsOf(entry['subsets']).filter((subset) => subset !== 'menu'),
      fonts: isRecord(fonts) ? Object.keys(fonts) : stringsOf(fonts),
      axes: axes.flatMap((axis) =>
        isRecord(axis) &&
        typeof axis['tag'] === 'string' &&
        typeof axis['min'] === 'number' &&
        typeof axis['max'] === 'number'
          ? [{ tag: axis['tag'], min: axis['min'], max: axis['max'] }]
          : [],
      ),
    });
  }
  return families;
}

export type GoogleRequest = {
  family: string;
  /** Weights such as `400`, or a range such as `100..900`. */
  weights: string[];
  styles: Array<'normal' | 'italic'>;
  axes: Array<{ tag: string; min: number; max: number }>;
  display: FontDisplay;
  preload: boolean;
  subsets: string[];
  /** The font class's weight and style, when it has only one. */
  weight?: string;
  style?: string;
};

export class FontOptionsError extends Error {
  override name = 'FontOptionsError';
}

function listOf<T>(value: T | T[] | undefined): T[] | undefined {
  return value === undefined ? undefined : Array.isArray(value) ? value : [value];
}

/** Check `googleFont` options against what the family offers. */
export function googleRequest(
  family: GoogleFamily,
  options: {
    weight?: string | number | Array<string | number>;
    style?: string | string[];
    subsets?: string[];
    axes?: string[];
    display?: FontDisplay;
    preload?: boolean;
  },
): GoogleRequest {
  const name = `googleFont('${family.family}')`;
  const weightAxis = family.axes.find((axis) => axis.tag === 'wght');
  const available = [...new Set(family.fonts.map((font) => font.replace(/i$/, '')))];
  const requested = listOf(options.weight)?.map(String) ?? [
    weightAxis !== undefined ? 'variable' : available.length === 1 ? (available[0] ?? '400') : '',
  ];
  if (requested.includes('')) {
    throw new FontOptionsError(`${name} needs a weight; the family has ${available.join(', ')}`);
  }
  const weights = requested.map((weight) => {
    if (weight === 'variable') {
      if (weightAxis === undefined || requested.length > 1) {
        throw new FontOptionsError(
          `${name}: 'variable' is only possible alone and for variable fonts; the family has weights ${available.join(', ')}`,
        );
      }
      return `${String(weightAxis.min)}..${String(weightAxis.max)}`;
    }
    const value = Number(weight);
    const inRange = weightAxis !== undefined && value >= weightAxis.min && value <= weightAxis.max;
    if (!available.includes(weight) && !inRange) {
      throw new FontOptionsError(
        `${name} has no weight ${weight}; it has ${weightAxis === undefined ? available.join(', ') : `${String(weightAxis.min)} to ${String(weightAxis.max)}`}`,
      );
    }
    return weight;
  });
  const styles = listOf(options.style) ?? ['normal'];
  const resolvedStyles = styles.map((style) => {
    if (style !== 'normal' && style !== 'italic') {
      throw new FontOptionsError(`${name}: style is 'normal' or 'italic', not '${style}'`);
    }
    if (style === 'italic' && !family.fonts.some((font) => font.endsWith('i'))) {
      throw new FontOptionsError(`${name} has no italic style`);
    }
    return style;
  });
  const subsets = options.subsets ?? [];
  for (const subset of subsets) {
    if (!family.subsets.includes(subset)) {
      throw new FontOptionsError(
        `${name} has no subset '${subset}'; it has ${family.subsets.join(', ')}`,
      );
    }
  }
  const preload = options.preload !== false;
  if (preload && subsets.length === 0) {
    throw new FontOptionsError(
      `${name} preloads its files and needs the subsets to preload, such as subsets: ['latin'], or preload: false`,
    );
  }
  const axes = (options.axes ?? []).map((tag) => {
    const axis = family.axes.find((candidate) => candidate.tag === tag);
    if (axis === undefined || tag === 'wght' || tag === 'ital') {
      const offered = family.axes
        .map((candidate) => candidate.tag)
        .filter((other) => other !== 'wght');
      throw new FontOptionsError(
        `${name} has no axis '${tag}' to add${offered.length === 0 ? '' : `; it has ${offered.join(', ')}`}`,
      );
    }
    if (!weights.every((weight) => weight.includes('..'))) {
      throw new FontOptionsError(`${name}: axes need weight: 'variable'`);
    }
    return axis;
  });
  const single =
    weights.length === 1 && !(weights[0] ?? '').includes('..') ? weights[0] : undefined;
  const onlyStyle = resolvedStyles.length === 1 ? resolvedStyles[0] : undefined;
  return {
    family: family.family,
    weights,
    styles: resolvedStyles,
    axes,
    display: options.display ?? 'swap',
    preload,
    subsets,
    ...(single === undefined ? {} : { weight: single }),
    ...(onlyStyle === undefined ? {} : { style: onlyStyle }),
  };
}

// The CSS2 API wants axis tags ordered alphabetically, lowercase before
// uppercase, and the value tuples in ascending order.
function axisOrder(left: string, right: string): number {
  const lowerLeft = left === left.toLowerCase();
  const lowerRight = right === right.toLowerCase();
  if (lowerLeft !== lowerRight) return lowerLeft ? -1 : 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The CSS2 API address for a request. */
export function googleCssUrl(request: GoogleRequest): string {
  const italic = request.styles.includes('italic');
  const tags = [...(italic ? ['ital'] : []), ...request.axes.map((axis) => axis.tag), 'wght'].sort(
    axisOrder,
  );
  const tuples: string[][] = [];
  for (const style of [...request.styles].sort()) {
    for (const weight of request.weights) {
      tuples.push(
        tags.map((tag) => {
          if (tag === 'ital') return style === 'italic' ? '1' : '0';
          if (tag === 'wght') return weight;
          const axis = request.axes.find((candidate) => candidate.tag === tag);
          return axis === undefined ? '' : `${String(axis.min)}..${String(axis.max)}`;
        }),
      );
    }
  }
  const firstNumber = (value: string): number => Number.parseFloat(value);
  tuples.sort((left, right) => {
    for (let index = 0; index < left.length; index += 1) {
      const difference = firstNumber(left[index] ?? '0') - firstNumber(right[index] ?? '0');
      if (difference !== 0) return difference;
    }
    return 0;
  });
  const family = request.family.replaceAll(' ', '+');
  const values = tuples.map((tuple) => tuple.join(',')).join(';');
  return `${GOOGLE_CSS}?family=${family}:${tags.join(',')}@${values}&display=${request.display}`;
}

export type GoogleFace = {
  subset: string;
  url: string;
  weight?: string;
  style?: string;
  unicodeRange?: string;
};

/** The faces of a CSS2 API stylesheet, with the subset each is labelled with. */
export function parseGoogleCss(css: string): GoogleFace[] {
  const faces: GoogleFace[] = [];
  for (const match of css.matchAll(/(?:\/\*\s*([^*]+?)\s*\*\/\s*)?@font-face\s*{([^}]*)}/g)) {
    const body = match[2] ?? '';
    const property = (name: string): string | undefined =>
      new RegExp(`${name}\\s*:\\s*([^;]+);`).exec(body)?.[1]?.trim();
    const url = /url\(([^)]+)\)/.exec(property('src') ?? '')?.[1]?.replace(/^['"]|['"]$/g, '');
    if (url === undefined) continue;
    const weight = property('font-weight');
    const style = property('font-style');
    const unicodeRange = property('unicode-range');
    faces.push({
      subset: match[1] ?? '',
      url,
      ...(weight === undefined ? {} : { weight }),
      ...(style === undefined ? {} : { style }),
      ...(unicodeRange === undefined ? {} : { unicodeRange }),
    });
  }
  return faces;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

async function readIfPresent(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writeAtomically(file: string, data: Uint8Array | string): Promise<void> {
  const temporary = `${file}.${String(process.pid)}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, file);
}

async function download(fetcher: Fetcher, url: string, init?: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(url, init);
  } catch (error) {
    throw new Error(`could not reach ${url}`, { cause: error });
  }
  if (!response.ok) {
    throw new Error(
      `${url} answered ${String(response.status)}: ${(await response.text()).slice(0, 300)}`,
    );
  }
  return response;
}

/**
 * Google Fonts files and data, kept in a directory so later builds work
 * without asking Google again.
 */
export class GoogleFonts {
  #metadata: Promise<Map<string, GoogleFamily>> | undefined;
  #refreshed = false;
  readonly #files = new Map<string, Promise<string>>();

  constructor(
    readonly directory: string,
    readonly fetcher: Fetcher = fetch,
  ) {}

  async #loadMetadata(refresh: boolean): Promise<Map<string, GoogleFamily>> {
    await mkdir(this.directory, { recursive: true });
    const file = `${this.directory}/metadata.json`;
    const cached = refresh ? undefined : await readIfPresent(file);
    if (cached !== undefined) return parseGoogleMetadata(JSON.parse(cached.toString('utf8')));
    const text = await (await download(this.fetcher, GOOGLE_METADATA)).text();
    const families = parseGoogleMetadata(JSON.parse(text));
    await writeAtomically(file, text);
    return families;
  }

  /** The family's metadata; a family the cached metadata lacks is looked up afresh once. */
  async family(name: string): Promise<GoogleFamily> {
    this.#metadata ??= this.#loadMetadata(false);
    let family = (await this.#metadata).get(name);
    if (family === undefined && !this.#refreshed) {
      this.#refreshed = true;
      this.#metadata = this.#loadMetadata(true);
      family = (await this.#metadata).get(name);
    }
    if (family === undefined) throw new FontOptionsError(`Google Fonts has no family '${name}'`);
    return family;
  }

  async stylesheet(url: string): Promise<string> {
    const file = `${this.directory}/${digest(url)}.css`;
    const cached = await readIfPresent(file);
    if (cached !== undefined) return cached.toString('utf8');
    const css = await (
      await download(this.fetcher, url, { headers: { 'user-agent': BROWSER_AGENT } })
    ).text();
    await writeAtomically(file, css);
    return css;
  }

  /** The local copy of a font file, named after its family. */
  file(url: string, family: string): Promise<string> {
    let pending = this.#files.get(url);
    if (pending === undefined) {
      pending = (async () => {
        const name = family.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const file = `${this.directory}/${name}-${digest(url).slice(0, 8)}.woff2`;
        if ((await readIfPresent(file)) === undefined) {
          const response = await download(this.fetcher, url);
          await writeAtomically(file, new Uint8Array(await response.arrayBuffer()));
        }
        return file;
      })();
      this.#files.set(url, pending);
    }
    return pending;
  }
}

// ---------------------------------------------------------------------------
// The transform

/** A default import of a file, standing for its URL. */
class ImportedFile {
  constructor(
    readonly identifier: string,
    readonly source: string,
  ) {}
}

type StaticValue =
  string | number | boolean | null | ImportedFile | StaticValue[] | { [key: string]: StaticValue };

type AstNode = { type: string; start: number; end: number } & Record<string, unknown>;

function isNode(value: unknown): value is AstNode {
  return isRecord(value) && typeof value['type'] === 'string' && typeof value['start'] === 'number';
}

function nodeAt(node: AstNode, key: string): AstNode | undefined {
  const value = node[key];
  return isNode(value) ? value : undefined;
}

function nodesAt(node: AstNode, key: string): AstNode[] {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function nameOf(node: AstNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.type === 'Identifier' && typeof node['name'] === 'string') return node['name'];
  if (node.type === 'Literal' && typeof node['value'] === 'string') return node['value'];
  return undefined;
}

function walk(node: AstNode, visit: (node: AstNode) => void): void {
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) walk(item, visit);
    } else if (isNode(value)) {
      walk(value, visit);
    }
  }
}

class NotStatic extends Error {}

function evaluate(node: AstNode, imports: ReadonlyMap<string, string>): StaticValue {
  switch (node.type) {
    case 'Literal': {
      const value = node['value'];
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        value === null
      ) {
        return value;
      }
      break;
    }
    case 'TemplateLiteral': {
      const [quasi] = nodesAt(node, 'quasis');
      const value = quasi === undefined ? undefined : quasi['value'];
      if (
        nodesAt(node, 'expressions').length === 0 &&
        isRecord(value) &&
        typeof value['cooked'] === 'string'
      ) {
        return value['cooked'];
      }
      break;
    }
    case 'UnaryExpression': {
      const argument = nodeAt(node, 'argument');
      const value = argument === undefined ? undefined : evaluate(argument, imports);
      if (node['operator'] === '-' && typeof value === 'number') return -value;
      break;
    }
    case 'ArrayExpression':
      return node['elements'] instanceof Array
        ? node['elements'].map((element) => {
            if (!isNode(element)) throw new NotStatic();
            return evaluate(element, imports);
          })
        : [];
    case 'ObjectExpression': {
      const object: Record<string, StaticValue> = {};
      for (const property of nodesAt(node, 'properties')) {
        const key = nameOf(nodeAt(property, 'key'));
        const value = nodeAt(property, 'value');
        if (
          property.type !== 'Property' ||
          property['computed'] === true ||
          key === undefined ||
          value === undefined
        ) {
          throw new NotStatic();
        }
        object[key] = evaluate(value, imports);
      }
      return object;
    }
    case 'Identifier': {
      const name = nameOf(node);
      const source = name === undefined ? undefined : imports.get(name);
      if (name !== undefined && source !== undefined) return new ImportedFile(name, source);
      break;
    }
  }
  throw new NotStatic();
}

function readString(value: StaticValue | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new FontOptionsError(`${what} must be a string`);
  return value;
}

function readWeight(value: StaticValue | undefined, what: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new FontOptionsError(`${what} must be a string or a number`);
  }
  return String(value);
}

function readBoolean(value: StaticValue | undefined, what: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new FontOptionsError(`${what} must be true or false`);
  return value;
}

function readStrings(value: StaticValue | undefined, what: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new FontOptionsError(`${what} must be a list of strings`);
  }
  return value.filter((item): item is string => typeof item === 'string');
}

const DISPLAYS: readonly FontDisplay[] = ['auto', 'block', 'swap', 'fallback', 'optional'];

function readDisplay(value: StaticValue | undefined): FontDisplay {
  if (value === undefined) return 'swap';
  const display = DISPLAYS.find((candidate) => candidate === value);
  if (display === undefined)
    throw new FontOptionsError(`display must be one of ${DISPLAYS.join(', ')}`);
  return display;
}

function readObject(value: StaticValue | undefined, what: string): Record<string, StaticValue> {
  if (value === undefined) return {};
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value instanceof ImportedFile
  ) {
    throw new FontOptionsError(`${what} must be an object`);
  }
  return value;
}

function readDeclarations(value: StaticValue | undefined): Array<{ prop: string; value: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new FontOptionsError('declarations must be a list');
  return value.map((item) => {
    const declaration = readObject(item, 'a declaration');
    const prop = readString(declaration['prop'], 'a declaration’s prop');
    const text = readString(declaration['value'], 'a declaration’s value');
    if (prop === undefined || text === undefined || !/^[a-z-]+$/.test(prop) || /[;{}]/.test(text)) {
      throw new FontOptionsError('a declaration is { prop: "font-feature-settings", value: "…" }');
    }
    return { prop, value: text };
  });
}

/** Where a font file of the source code is, and how the module refers to its URL. */
type FontFile = { url: string | ImportedFile; file?: string; weight?: string; style?: string };

export type FontsOptions = {
  /** Where downloaded Google Fonts are kept between builds. */
  cacheDirectory: string;
  fetcher?: Fetcher;
};

/** The `spark()` plugin that resolves `localFont` and `googleFont` calls. */
export function fonts(options: FontsOptions): Plugin {
  let root = process.cwd();
  let google: GoogleFonts | undefined;
  return {
    name: 'spark:fonts',
    configResolved(config) {
      root = config.root;
    },
    async transform(code, id) {
      if (!code.includes(FONT_MODULE)) return null;
      const parsed = parseSync(id, code, { lang: 'tsx' });
      const [problem] = parsed.errors;
      if (problem !== undefined)
        this.error(`could not read ${id} for its fonts: ${problem.message}`);
      const program: unknown = parsed.program;
      if (!isNode(program)) return null;

      const callees = new Map<string, 'localFont' | 'googleFont'>();
      const defaultImports = new Map<string, string>();
      for (const statement of nodesAt(program, 'body')) {
        if (statement.type !== 'ImportDeclaration') continue;
        const source = nameOf(nodeAt(statement, 'source'));
        for (const specifier of nodesAt(statement, 'specifiers')) {
          const local = nameOf(nodeAt(specifier, 'local'));
          if (local === undefined || source === undefined) continue;
          if (specifier.type === 'ImportDefaultSpecifier') defaultImports.set(local, source);
          const imported = nameOf(nodeAt(specifier, 'imported'));
          if (source === FONT_MODULE && (imported === 'localFont' || imported === 'googleFont')) {
            callees.set(local, imported);
          }
        }
      }
      if (callees.size === 0) return null;

      const calls: Array<{ node: AstNode; kind: 'localFont' | 'googleFont' }> = [];
      walk(program, (node) => {
        if (node.type !== 'CallExpression') return;
        const kind = callees.get(nameOf(nodeAt(node, 'callee')) ?? '');
        if (kind !== undefined) calls.push({ node, kind });
      });
      if (calls.length === 0) return null;

      const magic = new MagicString(code);
      const imports: string[] = [];
      const urlImport = (specifier: string): string => {
        const identifier = `__spark_font_file_${String(imports.length)}`;
        imports.push(`import ${identifier} from ${JSON.stringify(`${specifier}?url`)};`);
        return identifier;
      };
      const module = relative(root, id);

      for (const { node, kind } of calls) {
        const location = `${kind}() in ${module}`;
        let values: StaticValue[];
        try {
          values = nodesAt(node, 'arguments').map((argument) => evaluate(argument, defaultImports));
        } catch (error) {
          if (!(error instanceof NotStatic)) throw error;
          this.error(
            `${location}: the options must be written out as literals, so the build can read them`,
            node.start,
          );
        }
        const fontId = digest(`${module}\u0000${code.slice(node.start, node.end)}`).slice(0, 8);
        let definition: FontDefinition;
        let files: FontFile[];
        try {
          if (kind === 'localFont') {
            ({ definition, files } = await localDefinition(
              fontId,
              values[0],
              async (path) => {
                const specifier = path.startsWith('.') ? path : `./${path.replace(/^\/+/, '')}`;
                const resolved = await this.resolve(specifier, id);
                if (resolved === null) throw new FontOptionsError(`there is no font file ${path}`);
                return { specifier, file: resolved.id.split('?')[0] ?? resolved.id };
              },
              async (file) => {
                this.addWatchFile(file);
                return fontMetrics(await readFile(file));
              },
            ));
          } else {
            google ??= new GoogleFonts(options.cacheDirectory, options.fetcher);
            ({ definition, files } = await googleDefinition(fontId, values[0], values[1], google));
          }
        } catch (error) {
          if (error instanceof FontOptionsError || error instanceof FontFormatError) {
            this.error(`${location}: ${error.message}`, node.start);
          }
          throw new Error(`${location} could not be resolved`, { cause: error });
        }
        const identifiers = files.map((file) =>
          file.url instanceof ImportedFile ? file.url.identifier : urlImport(file.url),
        );
        const placeholders = identifiers.map((_, index) => `__spark_font_url_${String(index)}__`);
        const text = JSON.stringify({
          ...definition,
          faces: definition.faces.map((face, index) => ({
            ...face,
            url: placeholders[index] ?? face.url,
          })),
        }).replace(
          /"__spark_font_url_(\d+)__"/g,
          (_, index: string) => identifiers[Number(index)] ?? '""',
        );
        magic.overwrite(node.start, node.end, `__spark_define_font(${text})`);
      }
      magic.prepend(
        `import { defineFont as __spark_define_font } from '${FONT_MODULE}';\n${imports.join('\n')}\n`,
      );
      return { code: magic.toString(), map: magic.generateMap({ hires: 'boundary', source: id }) };
    },
  };
}

async function localDefinition(
  id: string,
  value: StaticValue | undefined,
  resolve: (path: string) => Promise<{ specifier: string; file: string }>,
  measure: (file: string) => Promise<FontMetrics>,
): Promise<{ definition: FontDefinition; files: FontFile[] }> {
  const options = readObject(value, 'the options');
  const weight = readWeight(options['weight'], 'weight');
  const style = readString(options['style'], 'style');
  const preload = readBoolean(options['preload'], 'preload') ?? true;
  const sources = options['src'];
  const list: Array<{ path: StaticValue; weight?: string; style?: string }> =
    typeof sources === 'string' || sources instanceof ImportedFile
      ? [{ path: sources }]
      : Array.isArray(sources)
        ? sources.map((source) => {
            const entry = readObject(source, 'an entry of src');
            const entryWeight = readWeight(entry['weight'], 'an entry’s weight');
            const entryStyle = readString(entry['style'], 'an entry’s style');
            return {
              path: entry['path'] ?? null,
              ...(entryWeight === undefined ? {} : { weight: entryWeight }),
              ...(entryStyle === undefined ? {} : { style: entryStyle }),
            };
          })
        : [];
  if (list.length === 0) throw new FontOptionsError('src names no font file');

  const files: FontFile[] = [];
  for (const source of list) {
    const faceWeight = source.weight ?? weight;
    const faceStyle = source.style ?? style;
    const common = {
      ...(faceWeight === undefined ? {} : { weight: faceWeight }),
      ...(faceStyle === undefined ? {} : { style: faceStyle }),
    };
    if (source.path instanceof ImportedFile) {
      const resolved = await resolve(source.path.source);
      files.push({ url: source.path, file: resolved.file, ...common });
    } else if (typeof source.path === 'string') {
      const resolved = await resolve(source.path);
      files.push({ url: resolved.specifier, file: resolved.file, ...common });
    } else {
      throw new FontOptionsError('every entry of src needs a path');
    }
  }

  const adjust = options['adjustFontFallback'];
  if (
    adjust !== undefined &&
    adjust !== false &&
    adjust !== 'Arial' &&
    adjust !== 'Times New Roman'
  ) {
    throw new FontOptionsError(`adjustFontFallback is 'Arial', 'Times New Roman' or false`);
  }
  const local = adjust ?? 'Arial';
  const regular = regularFace(files);
  const fallbackFaceDefinition =
    local === false || regular?.file === undefined
      ? undefined
      : fallbackFace(await measure(regular.file), local);
  const faces = files.map((file) => ({
    url: '',
    format: fontFormat(file.file ?? ''),
    ...(file.weight === undefined ? {} : { weight: file.weight }),
    ...(file.style === undefined ? {} : { style: file.style }),
    preload,
  }));
  const variable = readString(options['variable'], 'variable');
  return {
    files,
    definition: {
      id,
      faces,
      display: readDisplay(options['display']),
      ...(variable === undefined ? {} : { variable }),
      fallback: readStrings(options['fallback'], 'fallback') ?? [],
      ...(fallbackFaceDefinition === undefined ? {} : { fallbackFace: fallbackFaceDefinition }),
      declarations: readDeclarations(options['declarations']),
      ...singleWeightAndStyle(faces, weight, style),
    },
  };
}

async function googleDefinition(
  id: string,
  familyValue: StaticValue | undefined,
  value: StaticValue | undefined,
  google: GoogleFonts,
): Promise<{ definition: FontDefinition; files: FontFile[] }> {
  const name = readString(familyValue, 'the family');
  if (name === undefined) throw new FontOptionsError('the family is missing');
  const options = readObject(value, 'the options');
  const weightValue = options['weight'];
  const weight = Array.isArray(weightValue)
    ? weightValue.map((item, index) => readWeight(item, `weight ${String(index + 1)}`) ?? '')
    : readWeight(weightValue, 'weight');
  const styleValue = options['style'];
  const style = Array.isArray(styleValue)
    ? readStrings(styleValue, 'style')
    : readString(styleValue, 'style');
  const subsets = readStrings(options['subsets'], 'subsets');
  const axes = readStrings(options['axes'], 'axes');
  const preload = readBoolean(options['preload'], 'preload');
  const adjust = readBoolean(options['adjustFontFallback'], 'adjustFontFallback') ?? true;
  const variable = readString(options['variable'], 'variable');

  const family = await google.family(name);
  const request = googleRequest(family, {
    ...(weight === undefined ? {} : { weight }),
    ...(style === undefined ? {} : { style }),
    ...(subsets === undefined ? {} : { subsets }),
    ...(axes === undefined ? {} : { axes }),
    ...(preload === undefined ? {} : { preload }),
    display: readDisplay(options['display']),
  });
  const googleFaces = parseGoogleCss(await google.stylesheet(googleCssUrl(request)));
  if (googleFaces.length === 0) throw new FontOptionsError('Google Fonts sent no font faces');
  const local = await Promise.all(googleFaces.map((face) => google.file(face.url, family.family)));
  const files: FontFile[] = local.map((file) => ({ url: file, file }));
  const faces = googleFaces.map((face) => ({
    url: '',
    format: 'woff2',
    ...(face.weight === undefined ? {} : { weight: face.weight }),
    ...(face.style === undefined ? {} : { style: face.style }),
    ...(face.unicodeRange === undefined ? {} : { unicodeRange: face.unicodeRange }),
    preload: request.preload && request.subsets.includes(face.subset),
  }));

  let fallbackFaceDefinition: FallbackFace | undefined;
  if (adjust) {
    const latin = googleFaces.map((face, index) => ({ ...face, file: local[index] }));
    const candidates = latin.filter((face) => face.subset === 'latin');
    const regular = regularFace(candidates.length > 0 ? candidates : latin);
    if (regular?.file !== undefined) {
      fallbackFaceDefinition = fallbackFace(
        fontMetrics(await readFile(regular.file)),
        family.category === 'Serif' ? 'Times New Roman' : 'Arial',
      );
    }
  }
  return {
    files,
    definition: {
      id,
      faces,
      display: request.display,
      ...(variable === undefined ? {} : { variable }),
      fallback: readStrings(options['fallback'], 'fallback') ?? [],
      ...(fallbackFaceDefinition === undefined ? {} : { fallbackFace: fallbackFaceDefinition }),
      declarations: [],
      ...(request.weight === undefined ? {} : { weight: request.weight }),
      ...(request.style === undefined ? {} : { style: request.style }),
    },
  };
}
