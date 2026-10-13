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
import { renderToReadableStream, renderToString } from 'react-dom/server.edge';

import { interruptOf } from '../interrupts.js';
import { InsertedHTMLProvider, type InsertedHTML } from './inserted-html.js';
import type { Payload } from './payload.js';
import { injectRscPayload } from './rsc-payload.js';
import { App } from './router.js';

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
