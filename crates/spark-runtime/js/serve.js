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

// The JavaScript half of the request bridge (see `bridge.rs`).

import {
  op_spark_request_chunk,
  op_spark_request_take,
  op_spark_response_chunk,
  op_spark_response_end,
  op_spark_response_error,
  op_spark_response_head,
} from 'ext:core/ops';

// Created on first use: this module is evaluated before the bootstrap has
// installed `TextEncoder` on the global object.
let encoder;

function describe(error) {
  if (error instanceof Error) return error.stack ?? `${error.name}: ${error.message}`;
  return String(error);
}

import { AsyncLocalStorage } from 'ext:spark_bootstrap/async_local_storage.js';

// Which request the running code belongs to, so commands called from deep
// inside a render still see their own request.
const requestStorage = new AsyncLocalStorage();

export function currentRequestId() {
  return requestStorage.getStore()?.id ?? -1;
}

/** Fetches made while handling the current request, by what they asked for. */
export function currentFetchMemo() {
  return requestStorage.getStore()?.fetches;
}

export function serve(handler, id) {
  return requestStorage.run({ id, fetches: new Map() }, () => respond(handler, id));
}

async function respond(handler, id) {
  try {
    const { method, url, headers, hasBody, context } = op_spark_request_take(id);
    const body = hasBody
      ? new ReadableStream({
          async pull(controller) {
            const chunk = await op_spark_request_chunk(id);
            if (chunk.byteLength === 0) controller.close();
            else controller.enqueue(chunk);
          },
        })
      : null;
    const response = await handler(
      new Request(url, { method, headers, body, duplex: 'half' }),
      context === null ? undefined : JSON.parse(context),
    );
    if (!(response instanceof Response)) {
      throw new TypeError('the request handler must return a Response');
    }
    op_spark_response_head(id, response.status, [...response.headers]);
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk =
          typeof value === 'string' ? (encoder ??= new TextEncoder()).encode(value) : value;
        const stillReading = await op_spark_response_chunk(id, chunk);
        if (!stillReading) {
          await reader.cancel('the client disconnected');
          break;
        }
      }
    }
    op_spark_response_end(id);
  } catch (error) {
    op_spark_response_error(id, describe(error));
  }
}
