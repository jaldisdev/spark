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

import { Suspense } from 'react';

// Ten cards whose data arrives at different times, as a dashboard waiting on
// several services would: five after 100 ms, three after 500 ms, two after a
// second. The data comes over HTTP from benchmarks/delay-server.ts.
const DELAYS = [100, 100, 100, 100, 100, 500, 500, 500, 1000, 1000];
const DATA_SOURCE = 'http://127.0.0.1:3399';

async function Card({ number, delay }: { number: number; delay: number }) {
  const response = await fetch(`${DATA_SOURCE}/?ms=${String(delay)}&card=${String(number)}`, {
    cache: 'no-store',
  });
  const waited = await response.text();
  return (
    <article>
      <h2>Card {number}</h2>
      <p data-resolved>Resolved after {waited} ms.</p>
    </article>
  );
}

export default function Page() {
  return (
    <>
      <h1>Cards</h1>
      <p>The shell goes out at once; each card follows when its data is there.</p>
      {DELAYS.map((delay, index) => (
        <Suspense key={index} fallback={<p>Loading card {index + 1}…</p>}>
          <Card number={index + 1} delay={delay} />
        </Suspense>
      ))}
    </>
  );
}
