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

// Reading V8 stack traces and source maps for the development overlay.

export type Frame = {
  /** The function, when the stack names one. */
  name: string | undefined;
  /** A path as the dev server serves it (`/src/page.tsx`, `/@fs/…`) or an absolute path. */
  file: string;
  /** 1-based, as stacks count. */
  line: number;
  column: number;
};

const FRAME = /^\s*at (?:(.*?) \()?(.+?):(\d+):(\d+)\)?$/;

/** The frames of a V8 stack, without the message lines before them. */
export function parseStack(stack: string, origin?: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of stack.split('\n')) {
    const match = FRAME.exec(line);
    if (match === null) continue;
    const [, name, location = '', row = '0', column = '0'] = match;
    frames.push({
      name,
      file: normalizeFile(location, origin),
      line: Number(row),
      column: Number(column),
    });
  }
  return frames;
}

/** A frame's file as a path: file URLs and this page's URLs lose their scheme, host and query. */
export function normalizeFile(location: string, origin?: string): string {
  if (location.startsWith('file://')) return decodeURIComponent(new URL(location).pathname);
  if (origin !== undefined && location.startsWith(origin)) {
    return decodeURIComponent(new URL(location).pathname);
  }
  return location;
}

/**
 * Whether a frame is the application's own code, as opposed to a dependency,
 * Vite's or Spark's. Only those are shown expanded.
 */
export function isApplicationFrame(frame: Frame, frameworkPaths: readonly string[]): boolean {
  const file = frame.file;
  if (file === '' || file.startsWith('node:') || file.startsWith('ext:')) return false;
  if (file.includes('/node_modules/') || file.includes('/.vite/')) return false;
  if (
    file.startsWith('/@id/') ||
    file.startsWith('/@vite/') ||
    file.startsWith('/@react-refresh')
  ) {
    return false;
  }
  return !frameworkPaths.some((framework) => file.includes(framework));
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** One mapping segment: generated column, source index, source line, source column (all 0-based). */
type Segment = [number, number, number, number];

/** Decode a source map's `mappings` into segments per generated line. */
export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let source = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  for (const lineText of mappings.split(';')) {
    const segments: Segment[] = [];
    let generatedColumn = 0;
    for (const segmentText of lineText.split(',')) {
      if (segmentText === '') continue;
      const values: number[] = [];
      let value = 0;
      let shift = 0;
      for (const character of segmentText) {
        const digit = BASE64.indexOf(character);
        if (digit === -1) throw new Error(`a source map holds the invalid character ${character}`);
        value += (digit & 31) << shift;
        if ((digit & 32) === 0) {
          values.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        } else {
          shift += 5;
        }
      }
      const [column = 0, sourceDelta, lineDelta, columnDelta] = values;
      generatedColumn += column;
      if (sourceDelta === undefined || lineDelta === undefined || columnDelta === undefined)
        continue;
      source += sourceDelta;
      sourceLine += lineDelta;
      sourceColumn += columnDelta;
      segments.push([generatedColumn, source, sourceLine, sourceColumn]);
    }
    lines.push(segments);
  }
  return lines;
}

export type SourceMap = { sources: string[]; mappings: string; sourceRoot?: string };

/** Where a generated position comes from, or `undefined` when the map does not say. */
export function originalPosition(
  map: SourceMap,
  decoded: Segment[][],
  line: number,
  column: number,
): { source: string; line: number; column: number } | undefined {
  const segments = decoded[line - 1];
  if (segments === undefined || segments.length === 0) return undefined;
  let found: Segment | undefined;
  for (const segment of segments) {
    if (segment[0] > column - 1) break;
    found = segment;
  }
  found ??= segments[0];
  if (found === undefined) return undefined;
  const source = map.sources[found[1]];
  if (source === undefined) return undefined;
  return { source: (map.sourceRoot ?? '') + source, line: found[2] + 1, column: found[3] + 1 };
}

/** The source map a module carries inline, as Vite serves modules in development. */
export function inlineSourceMap(code: string): SourceMap | undefined {
  const match =
    /\/\/# sourceMappingURL=data:application\/json;(?:charset=utf-8;)?base64,([A-Za-z0-9+/=]+)\s*$/.exec(
      code,
    );
  if (match?.[1] === undefined) return undefined;
  const bytes = Uint8Array.from(atob(match[1]), (character) => character.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as SourceMap;
}
