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

const retained = [];

export default async function handler(request) {
  switch (new URL(request.url).pathname) {
    case '/spin':
      for (;;) {
        // Never yields: only termination gets this isolate back.
      }
    case '/grow':
      for (;;) retained.push(new Array(1_000_000).fill(retained.length));
    case '/reject':
      Promise.reject(new Error('nobody handles this'));
      return new Response('still answering');
    case '/environment':
      return Response.json(process.env);
    default:
      return new Response('ok');
  }
}
