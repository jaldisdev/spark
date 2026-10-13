//
// This source file is part of the Spark open source project.
//
// Copyright (c) 2026 Jaldis B.V.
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

// The files of a new application. They are the application's own from the
// moment they are written, so they carry no header of Spark's.

/** The versions a new application starts from. */
export type Versions = { spark: string; react: string };

export type Template = Record<string, string>;

export function basic(name: string, versions: Versions): Template {
  const packageJson = {
    name,
    private: true,
    type: 'module',
    scripts: {
      dev: 'spark dev',
      build: 'spark build',
      start: 'spark start',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      '@jaldis/spark': `^${versions.spark}`,
      react: `^${versions.react}`,
      'react-dom': `^${versions.react}`,
      'react-server-dom-webpack': `^${versions.react}`,
    },
    devDependencies: {
      '@types/react': '^19.3.0',
      '@types/react-dom': '^19.3.0',
      '@vitejs/plugin-react': '^6.3.0',
      typescript: '~6.0.3',
      vite: '^8.4.0',
    },
  };
  const tsconfig = {
    compilerOptions: {
      target: 'ES2024',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      jsx: 'react-jsx',
      strict: true,
      noUncheckedIndexedAccess: true,
      skipLibCheck: true,
      types: ['vite/client'],
    },
    include: ['src', 'vite.config.ts', 'spark.config.ts', '.build/types'],
  };
  return {
    'package.json': `${JSON.stringify(packageJson, null, 2)}\n`,
    'tsconfig.json': `${JSON.stringify(tsconfig, null, 2)}\n`,
    '.gitignore': 'node_modules/\n.build/\ntarget/\n',
    'vite.config.ts': `import spark from '@jaldis/spark/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [spark(), react()],
});
`,
    'spark.config.ts': `import { defineConfig } from '@jaldis/spark/config';

export default defineConfig({
  redirects: [],
  rewrites: [],
  headers: [],
});
`,
    'src/routes/layout.tsx': `import type { Metadata } from '@jaldis/spark/metadata';
import type { ReactNode } from 'react';

export const metadata: Metadata = {
  title: { template: '%s · ${name}', default: '${name}' },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    'src/routes/page.tsx': `import { Counter } from '../components/counter';

export default function Home() {
  return (
    <main>
      <h1>${name}</h1>
      <p>
        This page is a server component in <code>src/routes/page.tsx</code>. The button is a
        client component.
      </p>
      <Counter />
    </main>
  );
}
`,
    'src/routes/not-found.tsx': `export default function NotFound() {
  return <h1>Nothing here</h1>;
}
`,
    'src/components/counter.tsx': `'use client';

import { useState } from 'react';

export function Counter() {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      Clicked {count} {count === 1 ? 'time' : 'times'}
    </button>
  );
}
`,
  };
}

/** What an application with Rust adds. */
export function native(name: string, versions: Versions): Template {
  const crate = name.replace(/[^a-z0-9_-]/g, '-');
  return {
    'Cargo.toml': `[package]
name = "${crate}"
version = "0.1.0"
edition = "2024"
publish = false

[dependencies]
spark-framework = "${versions.spark}"
serde = { version = "1", features = ["derive"] }

[build-dependencies]
spark-build = "${versions.spark}"
`,
    'build.rs': `fn main() {
    spark_build::main();
}
`,
    'src/main.rs': `spark::include_native!();

fn main() -> std::process::ExitCode {
    spark::cli::run(|builder| builder.native(native()))
}
`,
    'src/routes/api/health/route.rs': `use spark::route::{Json, Request};

#[derive(serde::Serialize)]
pub struct Health {
    status: &'static str,
}

/// Answered in Rust, without entering JavaScript.
pub async fn get(_request: Request) -> Json<Health> {
    Json(Health { status: "ok" })
}
`,
  };
}
