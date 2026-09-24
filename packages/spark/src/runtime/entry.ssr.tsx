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
import { use, type ReactNode } from 'react';
import type { ReactFormState } from 'react-dom/client';
import { renderToReadableStream } from 'react-dom/server.edge';

import type { Payload } from './payload.js';
import { injectRscPayload } from './rsc-payload.js';
import { App } from './router.js';

export async function renderHtml(
  payload: ReadableStream<Uint8Array>,
  options: { formState?: unknown } = {},
): Promise<ReadableStream<Uint8Array>> {
  const [forHtml, forBrowser] = payload.tee();
  let decoded: Promise<Payload> | undefined;
  function Root(): ReactNode {
    decoded ??= createFromReadableStream<Payload>(forHtml);
    return <App initial={use(decoded).root} />;
  }
  const html = await renderToReadableStream(<Root />, {
    bootstrapModules: [getClientEntryUrl()],
    formState: (options.formState ?? null) as ReactFormState | null,
  });
  return html.pipeThrough(injectRscPayload(forBrowser));
}
