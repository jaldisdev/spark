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

import { revalidateTag, updateTag } from '@jaldis/spark/cache';
import { cookies } from '@jaldis/spark/headers';
import type { ReactNode } from 'react';

import { quote } from './quotes';

async function refreshQuotes() {
  'use server';
  await updateTag('quotes');
}

async function refreshQuotesLater() {
  'use server';
  // Served stale while computed again in the background.
  await revalidateTag('quotes', 'max');
}

let privateRuns = 0;

async function visitor(): Promise<string> {
  'use cache: private';
  privateRuns += 1;
  const jar = await cookies();
  return `${jar.get('visitor')?.value ?? 'anonymous'} (run ${String(privateRuns)})`;
}

export default async function CachedFunctions({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { who } = await searchParams;
  const greeting = 'Hello';

  // Cached with what it uses from around it (`greeting`) as part of its key;
  // `children` passes through and may differ from request to request.
  async function Framed({ children }: { children: ReactNode }) {
    'use cache';
    return (
      <section>
        <p id="framed">
          {greeting}, framed at {await quote('frame')}
        </p>
        {children}
      </section>
    );
  }

  return (
    <main>
      <h1>Cached functions</h1>
      <p id="quote">{await quote('topic')}</p>
      <Framed>
        <p id="who">{typeof who === 'string' ? who : 'nobody'}</p>
      </Framed>
      <p id="visitor">
        {await visitor()} / {await visitor()}
      </p>
      <form action={refreshQuotes}>
        <button type="submit">Refresh the quotes</button>
      </form>
      <form action={refreshQuotesLater}>
        <button type="submit">Refresh the quotes in the background</button>
      </form>
    </main>
  );
}
