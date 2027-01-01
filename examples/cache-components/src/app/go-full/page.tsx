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

import { Link } from '@jaldis/spark/link';

// The link's target is prefetched whole, rendered for this visitor.
export default function GoFull() {
  return (
    <main>
      <h1>Go, all of it</h1>
      <Link href="/shell" prefetch="viewport" prefetchFull>
        To the whole shell page
      </Link>
    </main>
  );
}
