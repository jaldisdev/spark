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

import { cookies } from '@jaldis/spark/headers';
import { redirect } from '@jaldis/spark/navigation';

import { SignIn } from './sign-in';

// Rendered again after signing in, it sends the visitor on to another page
// of the same group: the only boundary that catches the redirect, the root's,
// keeps the group as its child.
export default async function FrontDesk() {
  if ((await cookies()).get('front-desk') !== undefined) redirect('/front-desk/welcome');
  return <SignIn />;
}
