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

import { ErrorButtons, HydrationMismatch } from '../../../components/error-buttons';

export default function DevErrors() {
  return (
    <main>
      <h1>Errors in development</h1>
      <p>Each button fails in a different way; the overlay collects them all.</p>
      <ErrorButtons />
      <HydrationMismatch />
    </main>
  );
}
