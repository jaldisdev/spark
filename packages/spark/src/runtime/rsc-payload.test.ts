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

import { describe, expect, it } from 'vitest';

import { injectRscPayload } from './rsc-payload.js';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe('injectRscPayload', () => {
  it('places payload scripts between flushes, never inside an element React split', async () => {
    const html = streamOf([
      '<!DOCTYPE html><html><head><style>@font-face { font-family: a; ',
      'src: url(/a.woff2); }</style></head><body><p>hello</p>',
      '</body></html>',
    ]);
    const output = await new Response(
      html.pipeThrough(injectRscPayload(streamOf(['0:"payload"\n']), () => '<meta name="x">')),
    ).text();
    expect(output).toContain('<style>@font-face { font-family: a; src: url(/a.woff2); }</style>');
    expect(output).toContain('<meta name="x"></head>');
    expect(output.indexOf('<script>')).toBeGreaterThan(output.indexOf('</style>'));
    expect(
      output.endsWith('<script>(self.__spark_rsc??=[]).push(null)</script></body></html>'),
    ).toBe(true);
  });
});
