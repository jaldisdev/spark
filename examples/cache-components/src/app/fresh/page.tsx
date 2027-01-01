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

import { kv } from '@jaldis/spark/kv';
import { Suspense } from 'react';

// Uncached data is per request, however fast it answers: these are holes.
async function Fetched() {
  const response = await fetch('data:text/plain,fresh-from-fetch');
  return <p id="fetched">{await response.text()}</p>;
}

async function Stored() {
  const visits = (await kv.get<number>('fresh-visits')) ?? 0;
  await kv.set('fresh-visits', visits + 1);
  return <p id="stored">Visits {visits + 1}</p>;
}

// Cached for a minute, so it stays in the shell, which lasts as long.
async function Kept() {
  const response = await fetch('data:text/plain,kept-in-shell', { spark: { revalidate: 60 } });
  return <p id="kept">{await response.text()}</p>;
}

export default function Fresh() {
  return (
    <main>
      <h1>Fresh</h1>
      <Kept />
      <Suspense fallback={<p id="fetched-loading">Fetching…</p>}>
        <Fetched />
      </Suspense>
      <Suspense fallback={<p id="stored-loading">Counting…</p>}>
        <Stored />
      </Suspense>
    </main>
  );
}
