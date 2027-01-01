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

'use client';

import {
  useParams,
  usePathname,
  useSearchParams,
  useSelectedLayoutSegments,
} from '@jaldis/spark/navigation';

export function WhereAmI() {
  const pathname = usePathname();
  const query = useSearchParams().toString();
  const params = useParams();
  const segments = useSelectedLayoutSegments();
  return (
    <p id="where">
      {pathname}
      {query === '' ? '' : `?${query}`} · params {JSON.stringify(params)} · segments{' '}
      {JSON.stringify(segments)}
    </p>
  );
}

export function ConsoleSegments() {
  return (
    <p id="console-segments">
      console segments {JSON.stringify(useSelectedLayoutSegments('console'))}
    </p>
  );
}
