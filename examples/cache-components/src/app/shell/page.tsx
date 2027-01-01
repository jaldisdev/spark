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

import { cacheLife, cacheTag, updateTag } from '@jaldis/spark/cache';
import { cookies } from '@jaldis/spark/headers';
import type { Metadata } from '@jaldis/spark/metadata';
import { Suspense } from 'react';

import { Counter } from './counter';

// eslint-disable-next-line @typescript-eslint/require-await -- 'use cache' functions must be async
async function edition(): Promise<string> {
  'use cache';
  cacheLife('hours');
  cacheTag('edition');
  return `Edition of ${new Date().toISOString()}`;
}

// Slow on purpose: the stored shell goes out before metadata is resolved.
export async function generateMetadata(): Promise<Metadata> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return { title: 'Shell' };
}

async function newEdition() {
  'use server';
  await updateTag('edition');
}

async function Visitor() {
  const jar = await cookies();
  // Slow enough to tell the shell's arrival from the rest's.
  await new Promise((resolve) => setTimeout(resolve, 400));
  return <p id="visitor">Welcome, {jar.get('visitor')?.value ?? 'stranger'}</p>;
}

export default async function Shell() {
  return (
    <main>
      <h1>Shell</h1>
      <p id="edition">{await edition()}</p>
      <Suspense fallback={<p id="visitor-loading">Looking you up…</p>}>
        <Visitor />
      </Suspense>
      <Counter />
      <form action={newEdition}>
        <button type="submit">New edition</button>
      </form>
    </main>
  );
}
