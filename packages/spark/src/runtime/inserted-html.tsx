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

// Lets client components add HTML while the page is rendered on the server,
// such as the styles a CSS-in-JS library collected or a data cache to hand
// to the browser. In the browser it does nothing.

import { createContext, useContext, type ReactNode } from 'react';

export type InsertedHTML = () => ReactNode;

export const InsertedHTMLContext = createContext<((callback: InsertedHTML) => void) | null>(null);

/**
 * Register `callback` to be rendered into the HTML stream as it flushes.
 * Each flush calls every callback again; return only what is new.
 */
export function useServerInsertedHTML(callback: InsertedHTML): void {
  const register = useContext(InsertedHTMLContext);
  register?.(callback);
}

export function InsertedHTMLProvider({
  register,
  children,
}: {
  register: (callback: InsertedHTML) => void;
  children: ReactNode;
}): ReactNode {
  return <InsertedHTMLContext.Provider value={register}>{children}</InsertedHTMLContext.Provider>;
}
