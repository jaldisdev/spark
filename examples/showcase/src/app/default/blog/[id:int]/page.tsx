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

import type { Metadata } from '@jaldis/spark/metadata';
import { href, type PageProps } from '@jaldis/spark/routes';

export async function generateMetadata({ params }: PageProps<'/blog/[id:int]'>): Promise<Metadata> {
  const { id } = await params;
  return { title: `Post ${String(id)}`, openGraph: { type: 'article' } };
}

export default async function PostById({ params, searchParams }: PageProps<'/blog/[id:int]'>) {
  const { id } = await params;
  const { via } = await searchParams;
  return (
    <>
      <h1>Post by number: {id}</h1>
      {via === undefined ? null : <p id="via">Reached via {via}</p>}
      <a href={href('/blog/[id:int]', { id: id + 1 })}>Next post</a>
    </>
  );
}
