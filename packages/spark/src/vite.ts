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

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import rsc from '@vitejs/plugin-rsc';
import type { Plugin, PluginOption } from 'vite';

import { devRunner } from './dev.js';

export type SparkOptions = {
  /** Where the application's routes live, relative to the project root. */
  routesDirectory?: string;
};

const runtimeDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');

const APP_MODULE = 'virtual:spark/app';
const RESOLVED_APP_MODULE = `\0${APP_MODULE}`;

export default function spark(options: SparkOptions = {}): PluginOption[] {
  const rscEntry = path.join(runtimeDirectory, 'entry.rsc.js');
  return [
    rsc({
      entries: {
        rsc: rscEntry,
        ssr: path.join(runtimeDirectory, 'entry.ssr.js'),
        client: path.join(runtimeDirectory, 'entry.browser.js'),
      },
    }),
    applicationModule(options.routesDirectory ?? 'src/routes'),
    serverEnvironment(),
    singleReact(),
    serverOnlyModules(),
    devRunner({ runtimeDirectory, rscEntry }),
  ];
}

// Spark's own entries import React too. When the framework is linked or
// installed beside a different copy, two Reacts would meet in one render and
// every hook would fail, so all of them resolve to the application's copy.
function singleReact(): Plugin {
  return {
    name: 'spark:single-react',
    config() {
      return {
        resolve: { dedupe: ['react', 'react-dom', 'react-server-dom-webpack'] },
      };
    },
  };
}

function applicationModule(routesDirectory: string): Plugin {
  let root = process.cwd();
  return {
    name: 'spark:application',
    configResolved(config) {
      root = config.root;
    },
    resolveId(id) {
      return id === APP_MODULE ? RESOLVED_APP_MODULE : undefined;
    },
    load(id) {
      if (id !== RESOLVED_APP_MODULE) return undefined;
      const directory = path.resolve(root, routesDirectory);
      const layout = JSON.stringify(path.join(directory, 'layout.tsx'));
      const page = JSON.stringify(path.join(directory, 'page.tsx'));
      return `export { default as Layout } from ${layout};\nexport { default as Page } from ${page};\n`;
    },
  };
}

// The server bundles run in Spark's web-standard runtime, which has no
// `process`; React's development checks are settled at build time instead.
function serverEnvironment(): Plugin {
  return {
    name: 'spark:server-environment',
    configEnvironment(name, _config, environment) {
      if (name === 'client') return undefined;
      const mode = environment.mode === 'production' ? 'production' : 'development';
      return { define: { 'process.env.NODE_ENV': JSON.stringify(mode) } };
    },
  };
}

// `spark:` modules are provided by the server's runtime from its Rust
// plugins, so bundling leaves them alone. The browser has no such modules:
// importing one from client code is a mistake to stop at build time.
function serverOnlyModules(): Plugin {
  return {
    name: 'spark:server-only-modules',
    resolveId(id, importer) {
      if (!id.startsWith('spark:')) return undefined;
      if (this.environment.name === 'client') {
        this.error(
          `'${id}' runs Rust on the server and cannot be imported from client code` +
            (importer === undefined ? '' : ` (imported by ${importer})`),
        );
      }
      return { id, external: true };
    },
  };
}
