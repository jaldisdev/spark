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

import { revalidateTag } from '@jaldis/spark/cache';

// A small server the browser tests start; it tells the time and counts how
// often it was asked.
const UPSTREAM = 'http://127.0.0.1:4555/clock';

async function refreshClock() {
  'use server';
  await revalidateTag('clock');
}

async function clock(): Promise<string> {
  try {
    const response = await fetch(UPSTREAM, { spark: { revalidate: 3, tags: ['clock'] } });
    return await response.text();
  } catch (error) {
    console.error('the clock server is not running:', error);
    return 'the clock server is not running';
  }
}

export default async function Cached() {
  return (
    <main>
      <h1>Cached data</h1>
      <p id="clock">{await clock()}</p>
      <form action={refreshClock}>
        <button type="submit">Refresh the clock</button>
      </form>
    </main>
  );
}
