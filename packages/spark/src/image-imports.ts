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

// `import picture from './picture.jpg?image'`: the file's URL with its
// dimensions, which `<Image>` takes in place of width and height.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Plugin } from 'vite';

const QUERY = '?image';

/** The pixel size of a PNG, JPEG, GIF, WebP, AVIF or SVG file. */
export function imageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (start: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(start, start + length));
  try {
    if (text(1, 3) === 'PNG') return { width: view.getUint32(16), height: view.getUint32(20) };
    if (text(0, 4) === 'GIF8') {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    }
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) return undefined;
        const marker = bytes[offset + 1] ?? 0;
        const length = view.getUint16(offset + 2);
        // Start-of-frame markers, except the DHT, JPG and DAC ones among them.
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
        }
        offset += 2 + length;
      }
      return undefined;
    }
    if (text(0, 4) === 'RIFF' && text(8, 4) === 'WEBP') {
      const chunk = text(12, 4);
      if (chunk === 'VP8 ') {
        return {
          width: view.getUint16(26, true) & 0x3fff,
          height: view.getUint16(28, true) & 0x3fff,
        };
      }
      if (chunk === 'VP8L') {
        const bits = view.getUint32(21, true);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X') {
        const width = 1 + (view.getUint16(24, true) | ((bytes[26] ?? 0) << 16));
        const height = 1 + (view.getUint16(27, true) | ((bytes[29] ?? 0) << 16));
        return { width, height };
      }
      return undefined;
    }
    if (text(4, 4) === 'ftyp') {
      // The image spatial extents property of the primary item.
      for (let offset = 0; offset + 20 < bytes.length; offset += 1) {
        if (text(offset, 4) === 'ispe') {
          return { width: view.getUint32(offset + 8), height: view.getUint32(offset + 12) };
        }
      }
      return undefined;
    }
    const svg = new TextDecoder().decode(bytes.subarray(0, 4096));
    const root = /<svg\b[^>]*>/i.exec(svg)?.[0];
    if (root !== undefined) {
      const attribute = (name: string): number | undefined => {
        const value = new RegExp(`\\s${name}=["']([\\d.]+)(?:px)?["']`).exec(root)?.[1];
        return value === undefined ? undefined : Number(value);
      };
      const box = /viewBox=["'][\d.\s-]*?([\d.]+)[\s,]+([\d.]+)["']/.exec(root);
      const width = attribute('width') ?? (box?.[1] === undefined ? undefined : Number(box[1]));
      const height = attribute('height') ?? (box?.[2] === undefined ? undefined : Number(box[2]));
      if (width !== undefined && height !== undefined) {
        return { width: Math.round(width), height: Math.round(height) };
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  return undefined;
}

/** The `spark()` plugin for `?image` imports, and their type declarations. */
export function imageImports(buildDirectory: string): Plugin {
  let typesFile = path.resolve(buildDirectory, 'types/images.d.ts');
  return {
    name: 'spark:image-imports',
    // Ahead of Vite's own asset handling, which would make the import a URL.
    enforce: 'pre',
    configResolved(config) {
      typesFile = path.resolve(config.root, buildDirectory, 'types/images.d.ts');
    },
    async buildStart() {
      await mkdir(path.dirname(typesFile), { recursive: true });
      await writeFile(
        typesFile,
        `declare module '*${QUERY}' {\n  const image: import('@jaldis/spark/image').StaticImageData;\n  export default image;\n}\n`,
      );
    },
    async load(id) {
      if (!id.endsWith(QUERY)) return null;
      const file = id.slice(0, -QUERY.length);
      this.addWatchFile(file);
      const size = imageSize(await readFile(file));
      if (size === undefined) {
        this.error(
          `${file} is not an image whose size can be read (PNG, JPEG, GIF, WebP, AVIF or SVG)`,
        );
      }
      return [
        `import src from ${JSON.stringify(`${file}?url`)};`,
        `export default { src, width: ${String(size.width)}, height: ${String(size.height)} };`,
        '',
      ].join('\n');
    },
  };
}
