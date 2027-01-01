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

import {
  decodeMappings,
  inlineSourceMap,
  isApplicationFrame,
  originalPosition,
  parseStack,
} from './stack.js';

describe('parseStack', () => {
  it('reads server and browser frames', () => {
    const frames = parseStack(
      [
        'Error: broken',
        '    at Broken (file:///app/src/routes/broken/page.tsx:3:9)',
        '    at http://localhost:3000/src/components/counter.tsx?t=123:8:15',
        '    at renderWithHooks (http://localhost:3000/node_modules/.vite/deps/react-dom.js:10:1)',
      ].join('\n'),
      'http://localhost:3000',
    );
    expect(frames).toEqual([
      { name: 'Broken', file: '/app/src/routes/broken/page.tsx', line: 3, column: 9 },
      { name: undefined, file: '/src/components/counter.tsx', line: 8, column: 15 },
      {
        name: 'renderWithHooks',
        file: '/node_modules/.vite/deps/react-dom.js',
        line: 10,
        column: 1,
      },
    ]);
    expect(frames.map((frame) => isApplicationFrame(frame, ['/packages/spark/']))).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('source maps', () => {
  it('maps a generated position back to its source', () => {
    // Line 1: column 0 → a.ts 0:0, column 4 → a.ts 1:2. Line 2: column 2 → a.ts 3:4.
    const map = { sources: ['a.ts'], mappings: 'AAAA,IACE;EAEE' };
    const decoded = decodeMappings(map.mappings);
    expect(originalPosition(map, decoded, 1, 6)).toEqual({ source: 'a.ts', line: 2, column: 3 });
    expect(originalPosition(map, decoded, 2, 3)).toEqual({ source: 'a.ts', line: 4, column: 5 });
    expect(originalPosition(map, decoded, 9, 1)).toBeUndefined();
  });

  it('finds the map a module carries inline', () => {
    const map = { version: 3, sources: ['/src/x.tsx'], mappings: 'AAAA' };
    const code = `export {};\n//# sourceMappingURL=data:application/json;base64,${btoa(JSON.stringify(map))}\n`;
    expect(inlineSourceMap(code)?.sources).toEqual(['/src/x.tsx']);
    expect(inlineSourceMap('export {};')).toBeUndefined();
  });
});
