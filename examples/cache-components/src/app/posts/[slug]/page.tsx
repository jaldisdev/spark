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
import { notFound } from '@jaldis/spark/navigation';
import type { PageProps } from '@jaldis/spark/routes';

export function generateStaticParams() {
  return [{ slug: 'hello' }];
}

// eslint-disable-next-line @typescript-eslint/require-await -- 'use cache' functions must be async
async function post(slug: string): Promise<string> {
  'use cache';
  cacheLife('days');
  return `The post called ${slug}, written ${new Date().toISOString()}`;
}

export default async function Post({ params }: PageProps<'/posts/[slug]'>) {
  const { slug } = await params;
  if (slug === 'missing') notFound();
  return <p id="post">{await post(slug)}</p>;
}
