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

import {
  forbidden,
  httpError,
  interruptOf,
  notFound,
  permanentRedirect,
  redirect,
  unauthorized,
} from './interrupts.js';

function caught(action: () => never): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('the action did not throw');
}

describe('interrupts', () => {
  it('carry their meaning in the digest', () => {
    expect(interruptOf(caught(notFound))).toEqual({
      kind: 'http',
      status: 404,
      message: undefined,
    });
    expect(interruptOf(caught(forbidden))).toEqual({
      kind: 'http',
      status: 403,
      message: undefined,
    });
    expect(interruptOf(caught(unauthorized))).toEqual({
      kind: 'http',
      status: 401,
      message: undefined,
    });
    expect(interruptOf(caught(() => httpError(410, { message: 'Gone; for good' })))).toEqual({
      kind: 'http',
      status: 410,
      message: 'Gone; for good',
    });
    expect(interruptOf(caught(() => redirect('/login?next=/a;b')))).toEqual({
      kind: 'redirect',
      status: 307,
      location: '/login?next=/a;b',
    });
    expect(interruptOf(caught(() => permanentRedirect('/new')))).toEqual({
      kind: 'redirect',
      status: 308,
      location: '/new',
    });
  });

  it('survive being reduced to a digest, as on their way to the browser', () => {
    const error = caught(notFound) as { digest: string };
    expect(interruptOf({ digest: error.digest })).toEqual({
      kind: 'http',
      status: 404,
      message: undefined,
    });
  });

  it('are told apart from ordinary errors', () => {
    expect(interruptOf(new Error('boom'))).toBeUndefined();
    expect(interruptOf({ digest: 'something-else' })).toBeUndefined();
    expect(() => httpError(200)).toThrow(RangeError);
  });
});
