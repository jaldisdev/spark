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

import { injectRscPayload, readRscPayload } from './rsc-payload.js';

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

  it('carries text, split characters and binary rows to the browser unchanged', async () => {
    const encoder = new TextEncoder();
    const euro = encoder.encode('€');
    const chunks = [
      encoder.encode('0:"</script><!-- "\n1:"'),
      euro.subarray(0, 2),
      Uint8Array.of(...euro.subarray(2), 0x22, 0x0a),
      Uint8Array.of(0x32, 0x3a, 0xff, 0xfe, 0x00, 0x0a),
    ];
    const payload = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const output = await new Response(
      streamOf(['<html><head></head><body>', '</body></html>']).pipeThrough(
        injectRscPayload(payload),
      ),
    ).text();
    expect(output).not.toContain('</script><!--');

    // What the browser does with the inline scripts: each pushes one JSON value.
    globalThis.__spark_rsc = [];
    for (const match of output.matchAll(
      /<script>\(self\.__spark_rsc\?\?=\[\]\)\.push\((.*?)\)<\/script>/g,
    )) {
      globalThis.__spark_rsc.push(JSON.parse(match[1] ?? 'null') as [string] | string | null);
    }
    const received = new Uint8Array(await new Response(readRscPayload()).arrayBuffer());
    const sent = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      sent.set(chunk, offset);
      offset += chunk.length;
    }
    expect(received).toEqual(sent);
  });
});
