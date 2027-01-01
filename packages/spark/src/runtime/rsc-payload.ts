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

// Carries the RSC payload of the first render inside the HTML, so hydration
// does not have to request it again. Chunks travel as text, and as base64
// only where a binary row makes them invalid UTF-8.

declare global {
  // Filled by the inline scripts the server writes into the page: a text
  // chunk as `[text]`, a binary one as base64, the end as `null`.
  var __spark_rsc: Array<[string] | string | null> | undefined;
}

const encoder = new TextEncoder();
const CLOSING = encoder.encode('</body></html>');
const HEAD_END = '</head>';

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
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

/** Where the last complete UTF-8 character of `bytes` ends. */
function completeLength(bytes: Uint8Array): number {
  for (let index = bytes.length - 1; index >= Math.max(0, bytes.length - 4); index -= 1) {
    const byte = bytes[index] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const needed = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return bytes.length - index < needed ? index : bytes.length;
  }
  return bytes.length;
}

function script(entry: [string] | string | null): string {
  // `<` is escaped so the text can never close the script or open a comment.
  const value = JSON.stringify(entry).replaceAll('<', '\\u003c');
  return `<script>(self.__spark_rsc??=[]).push(${value})</script>`;
}

/** The payload's chunks as inline scripts: text where it is UTF-8, base64 where not. */
async function payloadScripts(
  payload: ReadableStream<Uint8Array>,
  scripts: string[],
): Promise<void> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const reader = payload.getReader();
  // The bytes of a character a chunk boundary split, carried to the next.
  let carried = new Uint8Array(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let bytes = value;
    if (carried.length > 0) {
      bytes = new Uint8Array(carried.length + value.length);
      bytes.set(carried);
      bytes.set(value, carried.length);
    }
    const complete = completeLength(bytes);
    let text: string | undefined;
    try {
      text = decoder.decode(bytes.subarray(0, complete));
    } catch {
      // A binary row: this chunk travels as it is.
      text = undefined;
    }
    if (text === undefined) {
      scripts.push(script(toBase64(bytes)));
      carried = new Uint8Array(0);
    } else {
      if (text !== '') scripts.push(script([text]));
      carried = bytes.slice(complete);
    }
  }
  if (carried.length > 0) scripts.push(script(toBase64(carried)));
  scripts.push(script(null));
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

function endsWith(bytes: Uint8Array, suffix: Uint8Array): boolean {
  if (bytes.length < suffix.length) return false;
  const start = bytes.length - suffix.length;
  return suffix.every((byte, index) => bytes[start + index] === byte);
}

/** Interleave the payload's chunks with the HTML stream as inline scripts. */
export function injectRscPayload(
  payload: ReadableStream<Uint8Array>,
  /** HTML that client components asked to insert, called at every flush. */
  inserted: () => string = () => '',
): TransformStream<Uint8Array, Uint8Array> {
  const scripts: string[] = [];
  let closing = false;
  let headPassed = false;
  const collected = payloadScripts(payload, scripts);

  // React writes one flush as several chunks, split wherever its buffer
  // fills: inside a tag, or inside a long `<style>`. Scripts placed between
  // those chunks would become part of them, so a flush is collected and the
  // scripts follow it once React has finished writing it. The HTML itself
  // passes through as bytes; only the document's start is read as text, to
  // put inserted HTML into the head.
  let pending: Uint8Array[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const emit = (controller: TransformStreamDefaultController<Uint8Array>): void => {
    timer = undefined;
    let html = pending.length === 1 ? (pending[0] ?? new Uint8Array(0)) : concat(pending);
    pending = [];
    if (endsWith(html, CLOSING)) {
      html = html.subarray(0, html.length - CLOSING.length);
      closing = true;
    }
    const extra = inserted();
    if (!headPassed) {
      let text = new TextDecoder().decode(html);
      const headEnd = text.indexOf(HEAD_END);
      if (extra !== '') {
        // Until the head has gone out, inserted HTML belongs in it.
        text = headEnd >= 0 ? text.slice(0, headEnd) + extra + text.slice(headEnd) : extra + text;
      }
      headPassed = headEnd >= 0;
      html = encoder.encode(text);
    } else if (extra !== '') {
      controller.enqueue(encoder.encode(extra));
    }
    if (html.length > 0) controller.enqueue(html);
    if (scripts.length > 0) controller.enqueue(encoder.encode(scripts.splice(0).join('')));
  };

  return new TransformStream({
    transform(chunk, controller) {
      pending.push(chunk);
      timer ??= setTimeout(() => {
        emit(controller);
      }, 0);
    },
    async flush(controller) {
      if (timer !== undefined) clearTimeout(timer);
      await collected;
      emit(controller);
      if (closing) controller.enqueue(CLOSING);
    },
  });
}

/** The payload the server inlined, as the stream it was on the server. */
export function readRscPayload(): ReadableStream<Uint8Array> {
  const queue = (globalThis.__spark_rsc ??= []);
  return new ReadableStream({
    start(controller) {
      const receive = (entry: [string] | string | null): void => {
        if (entry === null) controller.close();
        else if (typeof entry === 'string') controller.enqueue(fromBase64(entry));
        else controller.enqueue(encoder.encode(entry[0]));
      };
      for (const entry of queue) receive(entry);
      queue.push = (...entries: Array<[string] | string | null>): number => {
        for (const entry of entries) receive(entry);
        return 0;
      };
    },
  });
}
