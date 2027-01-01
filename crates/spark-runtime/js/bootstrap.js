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

// Installs the web-standard globals Spark's server code may rely on. The
// implementations come from Deno's web extensions; only the wiring into
// `globalThis` lives here.

import { core, internals } from 'ext:core/mod.js';
import { op_spark_environment, op_spark_invoke, op_spark_invoke_sync } from 'ext:core/ops';
import { AsyncLocalStorage } from 'ext:spark_bootstrap/async_local_storage.js';
import { currentFetchMemo, currentRequestId, serve } from 'ext:spark_bootstrap/serve.js';

// Deno's fetch reports OpenTelemetry spans through these slots and loads the
// full telemetry implementation when they are empty. Spark traces requests in
// Rust instead, so fetch is given a tracer that is permanently switched off.
const DID_NOT_ENTER = Symbol('spark.telemetry.didNotEnter');
internals.__telemetry = {
  TRACING_ENABLED: false,
  PROPAGATORS: [],
  DID_NOT_ENTER,
  builtinTracer() {
    throw new Error('tracing is disabled');
  },
  ContextManager: { active: () => undefined },
  enterSpan: () => DID_NOT_ENTER,
  exitSpan() {},
};
internals.__telemetryUtil = {
  updateSpanFromClientResponse() {},
  updateSpanFromError() {},
  updateSpanFromRequest() {},
};

const url = core.loadExtScript('ext:deno_web/00_url.js');
const urlPattern = core.loadExtScript('ext:deno_web/01_urlpattern.js');
const console = core.loadExtScript('ext:deno_web/01_console.js');
const domException = core.loadExtScript('ext:deno_web/01_dom_exception.js');
const event = core.loadExtScript('ext:deno_web/02_event.js');
const structuredClone = core.loadExtScript('ext:deno_web/02_structured_clone.js');
const timers = core.loadExtScript('ext:deno_web/02_timers.js');
const abortSignal = core.loadExtScript('ext:deno_web/03_abort_signal.js');
const base64 = core.loadExtScript('ext:deno_web/05_base64.js');
const streams = core.loadExtScript('ext:deno_web/06_streams.js');
const textEncoding = core.loadExtScript('ext:deno_web/08_text_encoding.js');
const file = core.loadExtScript('ext:deno_web/09_file.js');
const messagePort = core.loadExtScript('ext:deno_web/13_message_port.js');
const compression = core.loadExtScript('ext:deno_web/14_compression.js');
const performance = core.loadExtScript('ext:deno_web/15_performance.js');
const crypto = core.loadExtScript('ext:deno_crypto/00_crypto.js');
const headers = core.loadExtScript('ext:deno_fetch/20_headers.js');
const formData = core.loadExtScript('ext:deno_fetch/21_formdata.js');
const request = core.loadExtScript('ext:deno_fetch/23_request.js');
const response = core.loadExtScript('ext:deno_fetch/23_response.js');
const fetch = core.loadExtScript('ext:deno_fetch/26_fetch.js');

function nonEnumerable(value) {
  return { value, writable: true, enumerable: false, configurable: true };
}

function readOnly(value) {
  return { value, enumerable: true, writable: false, configurable: true };
}

function getter(get) {
  return { get, enumerable: true, configurable: true };
}

// The framework may cache responses across requests. It installs its cache
// under this symbol; without one, every call goes to the network.
const DATA_CACHE = Symbol.for('spark.dataCache');

function upstream(outgoing, options) {
  const cache = globalThis[DATA_CACHE];
  return cache === undefined ? fetch.fetch(outgoing) : cache(outgoing, options, fetch.fetch);
}

// Identical GET and HEAD requests made while handling one request share one
// upstream call, so layouts and pages can each fetch what they need without
// coordinating. Each caller gets its own copy of the response. Requests
// that opt out, or that carry an abort signal one caller could fire for
// everyone, go straight through.
function memoizedFetch(input, init) {
  // `spark` options are Spark's own; a Request would drop them.
  const options = init?.spark;
  const outgoing = new request.Request(input, init);
  const memo = currentFetchMemo();
  const signal = init?.signal;
  if (
    memo === undefined ||
    (signal !== undefined && signal !== null) ||
    outgoing.cache === 'no-store' ||
    (outgoing.method !== 'GET' && outgoing.method !== 'HEAD')
  ) {
    return upstream(outgoing, options);
  }
  const headers = [...outgoing.headers].map(([name, value]) => `${name}:${value}`).join('\n');
  const key = `${outgoing.method} ${outgoing.url}\n${headers}`;
  let shared = memo.get(key);
  if (shared === undefined) {
    shared = upstream(outgoing, options);
    memo.set(key, shared);
  }
  return shared.then((response) => response.clone());
}

const printer = new console.Console((message, level) => core.print(message, level > 1));

Object.defineProperties(globalThis, {
  AbortController: nonEnumerable(abortSignal.AbortController),
  AsyncLocalStorage: nonEnumerable(AsyncLocalStorage),
  AbortSignal: nonEnumerable(abortSignal.AbortSignal),
  Blob: nonEnumerable(file.Blob),
  ByteLengthQueuingStrategy: nonEnumerable(streams.ByteLengthQueuingStrategy),
  CompressionStream: nonEnumerable(compression.CompressionStream),
  CountQueuingStrategy: nonEnumerable(streams.CountQueuingStrategy),
  Crypto: nonEnumerable(crypto.Crypto),
  CryptoKey: nonEnumerable(crypto.CryptoKey),
  CustomEvent: nonEnumerable(event.CustomEvent),
  DecompressionStream: nonEnumerable(compression.DecompressionStream),
  DOMException: nonEnumerable(domException.DOMException),
  ErrorEvent: nonEnumerable(event.ErrorEvent),
  Event: nonEnumerable(event.Event),
  EventTarget: nonEnumerable(event.EventTarget),
  File: nonEnumerable(file.File),
  FormData: nonEnumerable(formData.FormData),
  Headers: nonEnumerable(headers.Headers),
  MessageChannel: nonEnumerable(messagePort.MessageChannel),
  MessageEvent: nonEnumerable(event.MessageEvent),
  MessagePort: nonEnumerable(messagePort.MessagePort),
  Performance: nonEnumerable(performance.Performance),
  PromiseRejectionEvent: nonEnumerable(event.PromiseRejectionEvent),
  ReadableByteStreamController: nonEnumerable(streams.ReadableByteStreamController),
  ReadableStream: nonEnumerable(streams.ReadableStream),
  ReadableStreamBYOBReader: nonEnumerable(streams.ReadableStreamBYOBReader),
  ReadableStreamBYOBRequest: nonEnumerable(streams.ReadableStreamBYOBRequest),
  ReadableStreamDefaultController: nonEnumerable(streams.ReadableStreamDefaultController),
  ReadableStreamDefaultReader: nonEnumerable(streams.ReadableStreamDefaultReader),
  Request: nonEnumerable(request.Request),
  Response: nonEnumerable(response.Response),
  SubtleCrypto: nonEnumerable(crypto.SubtleCrypto),
  TextDecoder: nonEnumerable(textEncoding.TextDecoder),
  TextDecoderStream: nonEnumerable(textEncoding.TextDecoderStream),
  TextEncoder: nonEnumerable(textEncoding.TextEncoder),
  TextEncoderStream: nonEnumerable(textEncoding.TextEncoderStream),
  TransformStream: nonEnumerable(streams.TransformStream),
  TransformStreamDefaultController: nonEnumerable(streams.TransformStreamDefaultController),
  URL: nonEnumerable(url.URL),
  URLPattern: nonEnumerable(urlPattern.URLPattern),
  URLSearchParams: nonEnumerable(url.URLSearchParams),
  WritableStream: nonEnumerable(streams.WritableStream),
  WritableStreamDefaultController: nonEnumerable(streams.WritableStreamDefaultController),
  WritableStreamDefaultWriter: nonEnumerable(streams.WritableStreamDefaultWriter),
  atob: nonEnumerable(base64.atob),
  btoa: nonEnumerable(base64.btoa),
  clearInterval: nonEnumerable(clearInterval),
  clearTimeout: nonEnumerable(clearTimeout),
  console: nonEnumerable(printer),
  crypto: readOnly(crypto.crypto),
  fetch: nonEnumerable(memoizedFetch),
  performance: getter(() => performance.performance),
  reportError: nonEnumerable(event.reportError),
  self: getter(() => globalThis),
  setInterval: nonEnumerable(timers.setInterval),
  setTimeout: nonEnumerable(setTimeout),
  structuredClone: nonEnumerable(structuredClone.structuredClone),
});

event.setEventTargetData(globalThis);
event.saveGlobalThisReference(globalThis);
performance.setTimeOrigin();

// Timers without a delay run as immediate tasks, once the current task and
// its microtasks are done. Through Deno's timers they would wait for the next
// tick of the millisecond timer wheel, about 2 ms each, and React schedules
// its renders and flushes that way: a streamed Suspense boundary waits for
// several such timers before it reaches the network. The timer spec allows it:
// zero-delay timers still run in order, before any later timer with a delay.
// Their ids are negative, apart from the ids Deno's timers hand out.
const immediateTimers = new Map();
let lastImmediateTimer = 0;
// Unbound: Deno's timers refuse a `this` other than the global object.
const {
  setTimeout: delayedTimeout,
  clearTimeout: clearDelayed,
  clearInterval: clearRepeating,
} = timers;

function setTimeout(callback, delay, ...parameters) {
  if (typeof callback !== 'function' || (delay !== undefined && Number(delay) > 0)) {
    return delayedTimeout(callback, delay, ...parameters);
  }
  lastImmediateTimer -= 1;
  const id = lastImmediateTimer;
  const run = AsyncLocalStorage.bind(callback);
  const immediate = {
    _idleNext: null,
    _idlePrev: null,
    _onImmediate() {
      immediateTimers.delete(id);
      run(...parameters);
    },
    _destroyed: false,
    asyncId: 0,
    triggerAsyncId: 0,
  };
  // Referenced, so the event loop runs it rather than idling without it.
  immediate[core.kRefed] = true;
  core.immediateRefCount(true);
  core.queueImmediate(immediate);
  immediateTimers.set(id, immediate);
  return id;
}

function clearTimeout(id) {
  const immediate = immediateTimers.get(id);
  if (immediate === undefined) {
    clearDelayed(id);
    return;
  }
  immediateTimers.delete(id);
  core.clearImmediate(immediate);
}

// Browsers share one id space between timeouts and intervals.
function clearInterval(id) {
  if (immediateTimers.has(id)) clearTimeout(id);
  else clearRepeating(id);
}

// Picked up and removed by the Rust side right after start-up.
Object.defineProperty(globalThis, Symbol.for('spark.serve'), { value: serve, configurable: true });

// Only `env` is provided: libraries read it for configuration, while
// everything else on Node's `process` stays absent so code cannot mistake
// this runtime for Node.js.
Object.defineProperty(globalThis, 'process', {
  value: Object.freeze({ env: Object.freeze(Object.fromEntries(op_spark_environment())) }),
  writable: false,
  enumerable: false,
  configurable: true,
});

// A rejection nobody handled is a bug in one request's code; it is reported,
// but it must not take down an isolate that other requests are using.
core.setUnhandledPromiseRejectionHandler((_promise, reason) => {
  printer.error('Unhandled promise rejection:', reason);
  return true;
});

// The generated `spark:plugin/*` modules call Rust through these. The
// framework may wrap them, to keep commands out of what it renders once for
// everyone.
Object.defineProperty(globalThis, Symbol.for('spark.commands'), {
  configurable: true,
  value: Object.freeze({
    invoke: async (plugin, command, parameters) =>
      JSON.parse(await op_spark_invoke(plugin, command, parameters, currentRequestId())),
    invokeSync: (plugin, command, parameters) =>
      JSON.parse(op_spark_invoke_sync(plugin, command, parameters, currentRequestId())),
  }),
});
