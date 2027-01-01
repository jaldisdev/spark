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

/**
 * How server `fetch` caches a response, as `fetch(url, { spark: { … } })`.
 * A fetch is cached only when it asks to be, with `revalidate` or with
 * `cache: 'force-cache'`, and only for GET and HEAD requests.
 */
export type FetchCacheOptions = {
  /**
   * Seconds the response stays fresh. After that it is still served while
   * one request fetches it again. `false` keeps it until it is invalidated;
   * `0` does not cache.
   */
  revalidate?: number | false;
  /** Tags for `revalidateTag`. The page's path is added for `revalidatePath`. */
  tags?: string[];
  /** Where to keep it; defaults to `fetchCache.store` in `spark.config.ts`. */
  store?: 'memory' | 'kv';
  /**
   * Requests with `Authorization` or `Cookie` are not cached, since their
   * responses are usually personal. Set this when the response is the same
   * for everyone.
   */
  shared?: boolean;
};

declare global {
  interface RequestInit {
    spark?: FetchCacheOptions;
  }
}
