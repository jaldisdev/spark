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

// Carries the RSC payload of the first render inside the HTML, so hydration
// does not have to request it again. Chunks travel base64-encoded because a
// payload may contain binary rows that are not valid UTF-8.

declare global {
  // Filled by the inline scripts the server writes into the page.
  var __spark_rsc: Array<string | null> | undefined;
}

const CLOSING = '</body></html>';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function script(entry: string | null): string {
  const value = entry === null ? 'null' : JSON.stringify(entry);
  return `<script>(self.__spark_rsc??=[]).push(${value})</script>`;
}

/** Interleave the payload's chunks with the HTML stream as inline scripts. */
export function injectRscPayload(
  payload: ReadableStream<Uint8Array>,
  /** HTML that client components asked to insert, called at every flush. */
  inserted: () => string = () => '',
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const scripts: string[] = [];
  let closing = '';
  let headPassed = false;

  const collected = (async () => {
    const reader = payload.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      scripts.push(script(toBase64(value)));
    }
    scripts.push(script(null));
  })();

  // React writes one flush as several chunks, split wherever its buffer
  // fills: inside a tag, or inside a long `<style>`. Scripts placed between
  // those chunks would become part of them, so a flush is collected and the
  // scripts follow it once React has finished writing it.
  let pending = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    timer = undefined;
    let text = pending;
    pending = '';
    if (text.endsWith(CLOSING)) {
      text = text.slice(0, -CLOSING.length);
      closing = CLOSING;
    }
    const extra = inserted();
    if (extra !== '') {
      // Until the head has gone out, inserted HTML belongs in it.
      const headEnd = headPassed ? -1 : text.indexOf('</head>');
      if (headEnd >= 0) text = text.slice(0, headEnd) + extra + text.slice(headEnd);
      else text = extra + text;
    }
    if (text.includes('</head>')) headPassed = true;
    controller.enqueue(encoder.encode(text + scripts.splice(0).join('')));
  };

  return new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      timer ??= setTimeout(() => {
        emit(controller);
      }, 0);
    },
    async flush(controller) {
      if (timer !== undefined) clearTimeout(timer);
      await collected;
      pending += decoder.decode();
      emit(controller);
      if (closing !== '') controller.enqueue(encoder.encode(closing));
    },
  });
}

/** The payload the server inlined, as the stream it was on the server. */
export function readRscPayload(): ReadableStream<Uint8Array> {
  const queue = (globalThis.__spark_rsc ??= []);
  return new ReadableStream({
    start(controller) {
      const receive = (entry: string | null): void => {
        if (entry === null) controller.close();
        else controller.enqueue(fromBase64(entry));
      };
      for (const entry of queue) receive(entry);
      queue.push = (...entries: Array<string | null>): number => {
        for (const entry of entries) receive(entry);
        return 0;
      };
    },
  });
}
