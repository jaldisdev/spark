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

import { useState } from 'react';

function Exploding(): never {
  throw new Error('This component failed while rendering in the browser.');
}

/** Renders differently on the server and in the browser, on purpose. */
export function HydrationMismatch() {
  return <p>A number that differs between server and browser: {Math.random()}</p>;
}

export function ErrorButtons() {
  const [explode, setExplode] = useState(false);
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <button
        type="button"
        onClick={() => {
          throw new Error('A click handler threw.');
        }}
      >
        Throw in a handler
      </button>
      <button
        type="button"
        onClick={() => {
          void Promise.reject(new Error('A promise was rejected and nobody caught it.'));
        }}
      >
        Reject a promise
      </button>
      <button
        type="button"
        onClick={() => {
          setExplode(true);
        }}
      >
        Throw while rendering
      </button>
      {explode ? <Exploding /> : null}
    </div>
  );
}
