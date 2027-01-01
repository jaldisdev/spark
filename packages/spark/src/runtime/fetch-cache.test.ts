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

import { policyFor } from './fetch-cache.js';
import { dimensionsFingerprint } from './payload.js';

const url = 'https://api.example.com/catalog';

describe('policyFor', () => {
  it('caches only what asks to be cached', () => {
    expect(policyFor(new Request(url), undefined)).toBeUndefined();
    expect(policyFor(new Request(url), { tags: ['catalog'] })).toBeUndefined();
    expect(policyFor(new Request(url), { revalidate: 60 })?.revalidate).toBe(60);
    expect(policyFor(new Request(url), { revalidate: false })?.revalidate).toBeNull();
    expect(policyFor(new Request(url, { cache: 'force-cache' }), undefined)?.revalidate).toBeNull();
  });

  it('never caches what opts out or changes things', () => {
    expect(policyFor(new Request(url), { revalidate: 0 })).toBeUndefined();
    expect(policyFor(new Request(url, { cache: 'no-store' }), { revalidate: 60 })).toBeUndefined();
    expect(policyFor(new Request(url, { method: 'POST' }), { revalidate: 60 })).toBeUndefined();
  });

  it('leaves personal requests alone unless told they are shared', () => {
    const personal = () => new Request(url, { headers: { authorization: 'Bearer secret' } });
    expect(policyFor(personal(), { revalidate: 60 })).toBeUndefined();
    expect(policyFor(personal(), { revalidate: 60, shared: true })).toBeDefined();
  });

  it('tells responses apart by the headers they vary on', () => {
    const key = (language: string) =>
      policyFor(new Request(url, { headers: { 'accept-language': language } }), { revalidate: 60 })
        ?.key;
    expect(key('en')).not.toBe(key('de'));
    expect(key('en')).toBe(key('en'));
  });

  it('tells responses apart by the request dimensions', () => {
    const key = (dimensions: Record<string, string>) =>
      policyFor(new Request(url), { revalidate: 60 }, dimensions)?.key;
    expect(key({ language: 'de', region: 'at' })).not.toBe(key({ language: 'de', region: 'ch' }));
    expect(key({ language: 'de', region: 'at' })).toBe(key({ region: 'at', language: 'de' }));
    expect(key({})).not.toBe(key({ language: 'de' }));
  });
});

describe('dimensionsFingerprint', () => {
  it('is empty without dimensions and ignores their order', () => {
    expect(dimensionsFingerprint({})).toBe('');
    expect(dimensionsFingerprint({ a: '1', b: '2' })).toBe(
      dimensionsFingerprint({ b: '2', a: '1' }),
    );
    expect(dimensionsFingerprint({ a: '1' })).not.toBe(dimensionsFingerprint({ a: '2' }));
    expect(dimensionsFingerprint({ a: '1' })).toMatch(/^[0-9a-f]{8}$/);
  });
});
