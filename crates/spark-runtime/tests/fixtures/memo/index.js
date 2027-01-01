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

export default async function handler(request) {
  const upstream = new URL(request.url).searchParams.get('upstream');
  const read = async (response) => (await response).text();
  const [first, second] = await Promise.all([read(fetch(upstream)), read(fetch(upstream))]);
  const third = await read(fetch(upstream));
  const fresh = await read(fetch(upstream, { cache: 'no-store' }));
  const otherHeaders = await read(fetch(upstream, { headers: { 'x-variant': 'b' } }));
  return Response.json({ first, second, third, fresh, otherHeaders });
}
