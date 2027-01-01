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

import { Image } from '@jaldis/spark/image';

import landscape from '../../../images/landscape.jpg?image';
import small from '../../../images/landscape-small.png?image';
import type { Metadata } from '@jaldis/spark/metadata';

export const metadata: Metadata = { title: 'Images' };

export default function Images() {
  return (
    <>
      <h1>Images</h1>
      <Image
        id="hero"
        src={landscape}
        alt="Waves, as large as the screen needs"
        sizes="(max-width: 800px) 100vw, 800px"
        priority
      />
      <Image
        id="thumbnail"
        src={small}
        alt="Waves, small"
        width={128}
        height={80}
        placeholder="blur"
      />
      <div style={{ position: 'relative', width: 300, height: 200 }}>
        <Image
          id="filled"
          src={landscape}
          alt="Waves, filling a box"
          fill
          sizes="300px"
          style={{ objectFit: 'cover' }}
        />
      </div>
    </>
  );
}
