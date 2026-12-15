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

import { createFromReadableStream, getClientEntryUrl } from '@vitejs/plugin-rsc/ssr';
import { Fragment, use, type ReactNode } from 'react';
import type { ReactFormState } from 'react-dom/client';
import { renderToReadableStream, renderToString, resume } from 'react-dom/server.edge';
import { prerender } from 'react-dom/static.edge';

import { interruptOf } from '../interrupts.js';
import { InsertedHTMLProvider, type InsertedHTML } from './inserted-html.js';
import type { Payload } from './payload.js';
import { injectRscPayload } from './rsc-payload.js';
import { App } from './router.js';

/** The document React renders from a payload, and the HTML client components insert. */
function documentFor(forHtml: ReadableStream<Uint8Array>): {
  Root: () => ReactNode;
  inserted: () => string;
} {
  let decoded: Promise<Payload> | undefined;
  const callbacks = new Set<InsertedHTML>();
  const register = (callback: InsertedHTML): void => {
    callbacks.add(callback);
  };
  function Root(): ReactNode {
    decoded ??= createFromReadableStream<Payload>(forHtml);
    return (
      <InsertedHTMLProvider register={register}>
        <App initial={use(decoded)} />
      </InsertedHTMLProvider>
    );
  }
  const inserted = (): string => {
    if (callbacks.size === 0) return '';
    return renderToString(
      <>
        {[...callbacks].map((callback, index) => (
          <Fragment key={index}>{callback()}</Fragment>
        ))}
      </>,
    );
  };
  return { Root, inserted };
}

function logRenderError(error: unknown): void {
  // An interrupt reaches HTML rendering as the error of the component that
  // threw it; an error from the server component render arrives with a
  // digest and was logged there.
  const digest = (error as { digest?: unknown } | null)?.digest;
  if (interruptOf(error) === undefined && typeof digest !== 'string') console.error(error);
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    length += chunk.length;
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Prerender the document's static shell from a payload whose request-time
 * parts never arrive: what waits for them is left postponed, to be resumed
 * per request. No payload is inlined: the request's own follows the shell.
 */
export async function prerenderShell(
  payload: ReadableStream<Uint8Array>,
): Promise<{ prelude: Uint8Array; postponed: unknown }> {
  let finished!: () => void;
  const read = new Promise<void>((resolve) => {
    finished = resolve;
  });
  // The payload's holes never arrive. Its end is kept from React, which
  // would otherwise fail what still waits for them instead of postponing it
  // when the prerender is aborted.
  const reader = payload.getReader();
  const held = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) finished();
      else controller.enqueue(value);
    },
  });
  const { Root } = documentFor(held);
  const controller = new AbortController();
  const rendering = prerender(<Root />, {
    bootstrapModules: [getClientEntryUrl()],
    signal: controller.signal,
    onError(error: unknown) {
      // Aborting reports each postponed part with the abort's reason.
      if (!controller.signal.aborted) logRenderError(error);
    },
  });
  // Everything the payload holds has arrived; what React still waits for
  // after a turn of its own is request-time work.
  await read;
  await macrotask();
  controller.abort();
  const { prelude, postponed } = await rendering;
  return { prelude: await collect(prelude), postponed };
}

const DOCUMENT_END = new TextEncoder().encode('</body></html>');

/**
 * The end of a shell that has no holes: the request's payload for hydration,
 * and the closing tags the stored shell leaves out.
 */
export function completeShell(payload: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(DOCUMENT_END);
      controller.close();
    },
  }).pipeThrough(injectRscPayload(payload));
}

/** The rest of a postponed document, rendered from the request's full payload. */
export async function resumeShell(
  payload: ReadableStream<Uint8Array>,
  postponed: unknown,
): Promise<ReadableStream<Uint8Array>> {
  const [forHtml, forBrowser] = payload.tee();
  const { Root, inserted } = documentFor(forHtml);
  // React's own postponed state, passed back as it gave it.
  const html = await resume(<Root />, postponed as Parameters<typeof resume>[1], {
    onError: logRenderError,
  });
  return html.pipeThrough(injectRscPayload(forBrowser, inserted));
}

export async function renderHtml(
  payload: ReadableStream<Uint8Array>,
  options: { formState?: unknown } = {},
): Promise<ReadableStream<Uint8Array>> {
  const [forHtml, forBrowser] = payload.tee();
  let decoded: Promise<Payload> | undefined;
  const callbacks = new Set<InsertedHTML>();
  const register = (callback: InsertedHTML): void => {
    callbacks.add(callback);
  };
  function Root(): ReactNode {
    decoded ??= createFromReadableStream<Payload>(forHtml);
    return (
      <InsertedHTMLProvider register={register}>
        <App initial={use(decoded)} />
      </InsertedHTMLProvider>
    );
  }
  const inserted = (): string => {
    if (callbacks.size === 0) return '';
    return renderToString(
      <>
        {[...callbacks].map((callback, index) => (
          <Fragment key={index}>{callback()}</Fragment>
        ))}
      </>,
    );
  };
  const html = await renderToReadableStream(<Root />, {
    bootstrapModules: [getClientEntryUrl()],
    formState: (options.formState ?? null) as ReactFormState | null,
    onError(error: unknown) {
      // An interrupt (notFound(), redirect() …) reaches HTML rendering as the
      // error of the component that threw it, and the server component
      // render has already decided the response it leads to.
      // An error from the server component render arrives here again, with
      // a digest; it was logged there with its stack, so once is enough.
      const digest = (error as { digest?: unknown } | null)?.digest;
      if (interruptOf(error) === undefined && typeof digest !== 'string') console.error(error);
    },
  });
  return html.pipeThrough(injectRscPayload(forBrowser, inserted));
}
