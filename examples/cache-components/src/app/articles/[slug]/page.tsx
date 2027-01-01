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

import { cacheLife } from '@jaldis/spark/cache';
import type { Metadata } from '@jaldis/spark/metadata';
import type { PageProps } from '@jaldis/spark/routes';
import { Suspense } from 'react';

import { Slug } from './slug';

export function generateStaticParams() {
  return [{ slug: 'first' }];
}

// The same for every article, so the shell the route's URLs share can hold it.
export const metadata: Metadata = { title: 'Articles' };

// eslint-disable-next-line @typescript-eslint/require-await -- 'use cache' functions must be async
async function article(slug: string): Promise<string> {
  'use cache';
  cacheLife('days');
  return `The article called ${slug}`;
}

async function Article({ params }: Pick<PageProps<'/articles/[slug]'>, 'params'>) {
  const { slug } = await params;
  // Slow, so the shell is seen to arrive before it.
  await new Promise((resolve) => setTimeout(resolve, 300));
  return <p id="article">{await article(slug)}</p>;
}

export default function Articles({ params }: PageProps<'/articles/[slug]'>) {
  return (
    <main>
      <h1>Articles</h1>
      <Suspense fallback={<p id="article-loading">Finding the article…</p>}>
        <Article params={params} />
        <Slug />
      </Suspense>
    </main>
  );
}
