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
import type { PageProps } from '@jaldis/spark/routes';

// Opened from the gallery, a photo shows over it; loaded on its own, it is a page.
export default async function PhotoModal({ params }: PageProps<'/photos/[id:int]'>) {
  const { id } = await params;
  return (
    <div role="dialog" aria-label="Photo" id="photo">
      <h2>Photo {id} in the gallery</h2>
      <Link href={`/photos/${String(id + 1)}`}>Next photo</Link>{' '}
      <Link href="/gallery">All photos</Link> <Link dismiss="modal">Close</Link>
    </div>
  );
}
