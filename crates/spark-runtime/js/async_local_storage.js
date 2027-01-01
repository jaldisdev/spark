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

// Request-scoped storage that follows a logical task across `await`, timers and
// promise callbacks. V8 carries one value (the "continuation-preserved embedder
// data") along every continuation; Spark stores an immutable map from storage
// instance to value there, so nested `run` calls and concurrent requests in the
// same isolate never see each other's stores.

import { core } from 'ext:core/mod.js';

const { getAsyncContext, setAsyncContext } = core;

const EMPTY = new Map();

function currentContext() {
  return getAsyncContext() ?? EMPTY;
}

export class AsyncLocalStorage {
  #enabled = true;

  static bind(callback) {
    const captured = currentContext();
    return function bound(...parameters) {
      const previous = getAsyncContext();
      setAsyncContext(captured);
      try {
        return Reflect.apply(callback, this, parameters);
      } finally {
        setAsyncContext(previous);
      }
    };
  }

  static snapshot() {
    const captured = currentContext();
    return function runInSnapshot(callback, ...parameters) {
      const previous = getAsyncContext();
      setAsyncContext(captured);
      try {
        return Reflect.apply(callback, undefined, parameters);
      } finally {
        setAsyncContext(previous);
      }
    };
  }

  getStore() {
    if (!this.#enabled) return undefined;
    return currentContext().get(this);
  }

  run(store, callback, ...parameters) {
    this.#enabled = true;
    const previous = getAsyncContext();
    const next = new Map(currentContext());
    next.set(this, store);
    setAsyncContext(next);
    try {
      return Reflect.apply(callback, undefined, parameters);
    } finally {
      setAsyncContext(previous);
    }
  }

  exit(callback, ...parameters) {
    const previous = getAsyncContext();
    const next = new Map(currentContext());
    next.delete(this);
    setAsyncContext(next);
    try {
      return Reflect.apply(callback, undefined, parameters);
    } finally {
      setAsyncContext(previous);
    }
  }

  enterWith(store) {
    this.#enabled = true;
    const next = new Map(currentContext());
    next.set(this, store);
    setAsyncContext(next);
  }

  disable() {
    this.#enabled = false;
  }
}
