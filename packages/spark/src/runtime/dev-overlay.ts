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

// The error overlay of `spark dev`. It collects every error of the page,
// server and browser alike, behind a small trigger in the bottom-left corner,
// and shows them one at a time with their source. It is plain DOM in a shadow
// root: it must keep working when the application's React tree is what broke.

import type { ServerErrorReport } from './report.js';
import {
  decodeMappings,
  inlineSourceMap,
  isApplicationFrame,
  originalPosition,
  parseStack,
  type Frame,
} from './stack.js';

export type ErrorKind =
  'server' | 'runtime' | 'rejection' | 'caught' | 'recoverable' | 'hydration' | 'build';

type CollectedError = {
  id: number;
  kind: ErrorKind;
  name: string;
  message: string;
  stack: string;
  /** Where on the server it happened, for server errors. */
  where?: { phase: string; method: string; url: string };
  componentStack?: string;
  /** A code frame the build already produced, for build errors. */
  buildFrame?: string;
  buildLocation?: { file: string; line?: number; column?: number };
  count: number;
};

type Source = { file: string; line: number; column: number; lines: string[] };

const KIND_LABELS: Record<ErrorKind, string> = {
  server: 'Server error',
  runtime: 'Runtime error',
  rejection: 'Unhandled rejection',
  caught: 'Caught by an error boundary',
  recoverable: 'Recoverable error',
  hydration: 'Hydration mismatch',
  build: 'Build error',
};

const PHASE_LABELS: Record<string, string> = {
  render: 'while rendering',
  action: 'in a server action',
  handler: 'in a route handler',
  middleware: 'in middleware',
};

/** Spark's own package, to tell its frames from the application's. */
const FRAMEWORK_PATHS = (() => {
  // This module is `<package>/dist/runtime/dev-overlay.js`.
  const directory = new URL('../..', import.meta.url).pathname;
  return [directory, directory.replace(/^\/@fs/, '')];
})();

declare const __SPARK_DEV_ROOT__: string;
declare const __SPARK_VERSION__: string;

const STYLE = `
:host { all: initial; }
* , *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
.root {
  --bg: oklch(95.7% 0.012 266.3);
  --surface: oklch(100% 0 0);
  --surface-2: oklch(97.4% 0.009 268.5);
  --border: oklch(91.5% 0.018 270.8);
  --border-2: oklch(84.8% 0.028 272.5);
  --text: oklch(21.6% 0.006 56.043);
  --text-muted: oklch(55.3% 0.013 58.071);
  --text-dim: oklch(86.9% 0.005 56.366);
  --accent: oklch(54.1% 0.281 293.009);
  --error: oklch(27.8% 0.004 56.037);
  --code: oklch(54.6% 0.245 262.881);
  --debug: oklch(55.5% 0.163 48.998);
  --debug-soft: oklch(95.4% 0.038 75.164);
  --debug-border: oklch(90.1% 0.074 70.697);
  --debug-text: oklch(37.2% 0 0);
  --error-line: oklch(97% 0.018 20);
  --error-mark: oklch(60% 0.2 22);
  --mono: ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, "Courier New", monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", system-ui, sans-serif;
  --r: 6px;
  --r-md: 8px;
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.6;
  color: var(--text);
  -webkit-font-smoothing: antialiased;
}
@media (prefers-color-scheme: dark) {
  .root {
    --bg: oklch(17.8% 0.011 266.3);
    --surface: oklch(21.8% 0.013 267.4);
    --surface-2: oklch(25.4% 0.014 268.5);
    --border: oklch(30.8% 0.016 270.8);
    --border-2: oklch(38.4% 0.023 272.5);
    --text: oklch(92.8% 0.005 56.043);
    --text-muted: oklch(69.5% 0.012 58.071);
    --text-dim: oklch(45.2% 0.008 56.366);
    --accent: oklch(73.5% 0.168 293.009);
    --error: oklch(89.5% 0.004 56.037);
    --code: oklch(74.2% 0.132 262.881);
    --debug: oklch(79.5% 0.125 66.5);
    --debug-soft: oklch(29.5% 0.048 62.4);
    --debug-border: oklch(38.2% 0.068 64.8);
    --debug-text: oklch(86.5% 0.021 70.697);
    --error-line: oklch(28.5% 0.045 21.5);
    --error-mark: oklch(72.5% 0.163 22);
  }
}
button { font: inherit; color: inherit; background: none; border: none; cursor: pointer; }
.trigger {
  position: fixed; left: 16px; bottom: 16px; z-index: 2147483646;
  display: flex; align-items: center; gap: 8px;
  height: 36px; padding: 0 14px 0 10px;
  background: var(--surface); border: 1px solid var(--border-2); border-radius: 999px;
  box-shadow: 0 4px 16px oklch(0% 0 0 / 14%);
  font-family: var(--mono); font-size: 12px; font-weight: 600;
}
.trigger:hover { border-color: var(--error-mark); }
.trigger-mark { color: var(--accent); display: flex; }
.trigger-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--error-mark); }
.backdrop {
  position: fixed; inset: 0; z-index: 2147483647;
  background: oklch(17.8% 0.011 266.3 / 55%);
  display: flex; align-items: flex-start; justify-content: center;
  padding: 6vh 16px 16px; overflow-y: auto;
}
.panel {
  width: 100%; max-width: 860px; background: var(--bg);
  border: 1px solid var(--border-2); border-radius: 12px; overflow: hidden;
  box-shadow: 0 24px 64px oklch(0% 0 0 / 28%);
}
.topbar {
  display: flex; align-items: center; gap: 10px; padding: 0 16px 0 24px; height: 44px;
  background: var(--surface); border-bottom: 1px solid var(--border);
}
.topbar-brand { font-family: var(--mono); font-size: 12px; font-weight: 600; color: var(--accent); letter-spacing: 0.02em; }
.topbar-dot { width: 3px; height: 3px; border-radius: 50%; background: var(--text-dim); flex-shrink: 0; }
.badge {
  font-family: var(--mono); font-size: 10px; font-weight: 600; letter-spacing: 0.1em; text-transform: uppercase;
  padding: 2px 7px; border-radius: 4px;
  background: var(--debug-soft); color: var(--debug); border: 1px solid var(--debug-border);
}
.spacer { flex: 1; }
.pager { display: flex; align-items: center; gap: 4px; font-family: var(--mono); font-size: 12px; color: var(--text-muted); }
.icon-button { width: 28px; height: 28px; border-radius: var(--r); display: grid; place-items: center; color: var(--text-muted); }
.icon-button:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.icon-button:disabled { opacity: 0.35; cursor: default; }
.main { padding: 36px 32px 32px; }
.hero-status {
  font-family: var(--mono); font-size: clamp(22px, 4vw, 36px); font-weight: 700; line-height: 1.15;
  letter-spacing: -0.03em; color: var(--error); opacity: 0.88; word-break: break-word; margin-bottom: 6px;
}
.hero-title { font-family: var(--mono); font-size: 13px; color: var(--text-muted); margin-bottom: 16px; }
.hero-title .url { color: var(--code); }
.exception-value {
  font-family: var(--mono); font-size: 13px; white-space: pre-wrap; word-break: break-word; line-height: 1.65;
  padding: 12px 14px; background: var(--surface); border: 1px solid var(--border-2); border-radius: var(--r-md);
}
.repeat { margin-top: 8px; font-size: 12px; color: var(--text-muted); }
.rule { border: none; border-top: 1px solid var(--border); margin: 28px 0; }
.section-eyebrow {
  font-size: 10px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase;
  color: var(--text-muted); margin-bottom: 12px;
}
.traceback { list-style: none; display: flex; flex-direction: column; gap: 6px; }
.frame { background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-md); overflow: hidden; }
.frame--error { border-color: var(--border-2); }
.frame-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; padding: 8px 14px; }
.frame-name { font-family: var(--mono); font-size: 12px; color: var(--text); }
.frame-file { font-family: var(--mono); font-size: 12px; color: var(--code); text-align: left; text-decoration: underline transparent; }
.frame-file:hover { text-decoration-color: currentColor; }
.frame-loc { font-family: var(--mono); font-size: 12px; color: var(--text-muted); }
.context { border-top: 1px solid var(--border); background: var(--surface-2); overflow-x: auto; padding: 4px 0; }
.context-line { display: flex; font-family: var(--mono); font-size: 12px; line-height: 1.65; color: var(--text-muted); }
.context-line.current { background: var(--error-line); color: var(--text); }
.context-number { width: 52px; flex-shrink: 0; padding-right: 12px; text-align: right; color: var(--text-dim); user-select: none; }
.context-line.current .context-number { color: var(--error-mark); font-weight: 700; }
.context-code { white-space: pre; padding-right: 14px; }
.build-frame {
  font-family: var(--mono); font-size: 12px; white-space: pre; overflow-x: auto; padding: 10px 14px;
  background: var(--surface-2); border: 1px solid var(--border); border-radius: var(--r-md);
}
.toggle { font-size: 12px; color: var(--text-muted); padding: 6px 2px; }
.toggle:hover { color: var(--text); }
.framework .frame { opacity: 0.75; }
.component-stack {
  font-family: var(--mono); font-size: 12px; white-space: pre-wrap; color: var(--text-muted);
  padding: 10px 14px; background: var(--surface); border: 1px solid var(--border); border-radius: var(--r-md);
}
.notice {
  display: flex; gap: 12px; margin-top: 32px; padding: 12px 16px; border-radius: var(--r-md);
  background: var(--debug-soft); border: 1px solid var(--debug-border);
  font-size: 12px; color: var(--debug-text); line-height: 1.7;
}
.notice code { font-family: var(--mono); }
.actions { display: flex; gap: 8px; margin-top: 16px; }
.action {
  font-size: 12px; padding: 5px 10px; border-radius: var(--r);
  background: var(--surface); border: 1px solid var(--border-2); color: var(--text-muted);
}
.action:hover { color: var(--text); border-color: var(--text-muted); }
`;

const SPARK_MARK = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M13.5 2 4 13.5h6.5L9.5 22 20 9.5h-6.5L13.5 2Z"/></svg>`;

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  if (className !== undefined) created.className = className;
  for (const child of children) {
    if (child !== null && child !== undefined) created.append(child);
  }
  return created;
}

function openInEditor(file: string, line: number, column: number): void {
  fetch(
    `/__open-in-editor?file=${encodeURIComponent(`${file}:${String(line)}:${String(column)}`)}`,
  ).catch((error: unknown) => {
    console.error('opening the file in the editor failed:', error);
  });
}

const modules = new Map<string, Promise<string | undefined>>();
const sources = new Map<string, Promise<string[] | undefined>>();

async function fetchText(url: string): Promise<string | undefined> {
  const response = await fetch(url);
  return response.ok ? response.text() : undefined;
}

/** Map a browser frame (in code Vite transformed) back to the file it was written in. */
async function originalFrame(frame: Frame): Promise<Frame> {
  if (!frame.file.startsWith('/')) return frame;
  let code = modules.get(frame.file);
  if (code === undefined) {
    code = fetchText(frame.file);
    modules.set(frame.file, code);
  }
  const map = inlineSourceMap((await code) ?? '');
  if (map === undefined) return frame;
  const position = originalPosition(map, decodeMappings(map.mappings), frame.line, frame.column);
  if (position === undefined) return frame;
  const file = new URL(position.source, new URL(frame.file, location.origin)).pathname;
  return { ...frame, file, line: position.line, column: position.column };
}

async function sourceAround(frame: Frame): Promise<Source | undefined> {
  let lines = sources.get(frame.file);
  if (lines === undefined) {
    lines = fetchText(`/__spark/source?file=${encodeURIComponent(frame.file)}`).then((text) =>
      text?.split('\n'),
    );
    sources.set(frame.file, lines);
  }
  const loaded = await lines;
  if (loaded === undefined) return undefined;
  return { file: frame.file, line: frame.line, column: frame.column, lines: loaded };
}

/** The file as the developer knows it: relative to the project when it is in it. */
function displayFile(file: string): string {
  const absolute = file.replace(/^\/@fs/, '');
  // A dependency is known by its package, not by where the store keeps it.
  const dependency = absolute.lastIndexOf('/node_modules/');
  if (dependency !== -1) return absolute.slice(dependency + '/node_modules/'.length);
  const root = `${__SPARK_DEV_ROOT__}/`;
  if (absolute.startsWith(root)) return absolute.slice(root.length);
  return file.startsWith('/@fs/') ? absolute : file.replace(/^\/(?=src\/)/, '');
}

function formatFrame(frame: Frame): string {
  const location = `${displayFile(frame.file)}:${String(frame.line)}:${String(frame.column)}`;
  return frame.name === undefined ? `    at ${location}` : `    at ${frame.name} (${location})`;
}

/** The error as plain text, for pasting into an issue or a conversation. */
function errorReport(error: CollectedError, frames: readonly Frame[]): string {
  const sections = [`## Error Type\n${KIND_LABELS[error.kind]}`];
  const message = error.message === '' ? error.name : `${error.name}: ${error.message}`;
  const stack = frames.map(formatFrame).join('\n');
  sections.push(`## Error Message\n${message}${stack === '' ? '' : `\n\n${stack}`}`);
  if (error.where !== undefined) {
    const phase = PHASE_LABELS[error.where.phase] ?? error.where.phase;
    sections.push(`## Location\n${phase} · ${error.where.method} ${error.where.url}`);
  }
  const buildFrame = error.buildFrame?.trim() ?? '';
  if (buildFrame !== '') sections.push(`## Code Frame\n${buildFrame}`);
  const at = error.buildLocation;
  if (at !== undefined) {
    const position = at.line === undefined ? '' : `:${String(at.line)}:${String(at.column ?? 1)}`;
    sections.push(`## File\n${displayFile(at.file)}${position}`);
  }
  const componentStack = error.componentStack?.trim() ?? '';
  if (componentStack !== '') sections.push(`## Component Stack\n${componentStack}`);
  sections.push(`Spark version: ${__SPARK_VERSION__}`);
  return `${sections.join('\n\n')}\n`;
}

class Overlay {
  private readonly host = document.createElement('spark-dev-overlay');
  private readonly root: HTMLDivElement;
  private errors: CollectedError[] = [];
  private nextId = 1;
  private open = false;
  private index = 0;
  private showFramework = false;
  /** Frames resolved to their sources, by error. */
  private readonly resolved = new Map<number, Promise<Frame[]>>();

  constructor() {
    const shadow = this.host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = STYLE;
    this.root = element('div', 'root');
    shadow.append(style, this.root);
    document.addEventListener('keydown', (event) => {
      if (!this.open) return;
      if (event.key === 'Escape') this.setOpen(false);
      if (event.key === 'ArrowLeft') this.move(-1);
      if (event.key === 'ArrowRight') this.move(1);
    });
  }

  add(error: Omit<CollectedError, 'id' | 'count'>, show: boolean): void {
    const same = this.errors.find(
      (existing) =>
        existing.kind === error.kind &&
        existing.message === error.message &&
        existing.stack === error.stack,
    );
    if (same === undefined) {
      this.errors.push({ ...error, id: this.nextId++, count: 1 });
    } else {
      same.count += 1;
    }
    if (show && !this.open) {
      this.index = this.errors.length - 1;
      this.open = true;
    }
    this.render();
  }

  /** Errors a fix may have resolved go: they come back if it did not. */
  clear(kinds: readonly ErrorKind[]): void {
    this.errors = this.errors.filter((error) => !kinds.includes(error.kind));
    this.index = Math.min(this.index, Math.max(0, this.errors.length - 1));
    if (this.errors.length === 0) this.open = false;
    this.render();
  }

  private setOpen(open: boolean): void {
    this.open = open && this.errors.length > 0;
    this.render();
  }

  private move(step: number): void {
    const next = this.index + step;
    if (next < 0 || next >= this.errors.length) return;
    this.index = next;
    this.render();
  }

  private frames(error: CollectedError): Promise<Frame[]> {
    let frames = this.resolved.get(error.id);
    if (frames === undefined) {
      const parsed = parseStack(error.stack, location.origin);
      frames =
        error.kind === 'server'
          ? Promise.resolve(parsed)
          : Promise.all(
              parsed.map((frame) =>
                originalFrame(frame).catch((failure: unknown) => {
                  console.error(`mapping ${frame.file} to its source failed:`, failure);
                  return frame;
                }),
              ),
            );
      this.resolved.set(error.id, frames);
    }
    return frames;
  }

  private render(): void {
    if (!this.host.isConnected) document.body.append(this.host);
    this.root.replaceChildren();
    if (this.errors.length === 0) return;
    if (!this.open) {
      this.root.append(this.trigger());
      return;
    }
    const error = this.errors[this.index];
    if (error !== undefined) this.root.append(this.modal(error));
  }

  private trigger(): HTMLButtonElement {
    const count = this.errors.length;
    const mark = element('span', 'trigger-mark');
    mark.innerHTML = SPARK_MARK;
    const button = element(
      'button',
      'trigger',
      mark,
      element('span', 'trigger-dot'),
      `${String(count)} ${count === 1 ? 'issue' : 'issues'}`,
    );
    button.type = 'button';
    button.title = 'Show the errors of this page';
    button.addEventListener('click', () => {
      this.setOpen(true);
    });
    return button;
  }

  private modal(error: CollectedError): HTMLDivElement {
    const previous = element('button', 'icon-button', '‹');
    previous.disabled = this.index === 0;
    previous.addEventListener('click', () => {
      this.move(-1);
    });
    const next = element('button', 'icon-button', '›');
    next.disabled = this.index === this.errors.length - 1;
    next.addEventListener('click', () => {
      this.move(1);
    });
    const close = element('button', 'icon-button', '✕');
    close.title = 'Close (Esc)';
    close.addEventListener('click', () => {
      this.setOpen(false);
    });

    const topbar = element(
      'div',
      'topbar',
      element('span', 'topbar-brand', 'Spark'),
      element('span', 'topbar-dot'),
      element('span', 'badge', KIND_LABELS[error.kind]),
      element('span', 'spacer'),
      element(
        'span',
        'pager',
        previous,
        `${String(this.index + 1)} of ${String(this.errors.length)}`,
        next,
      ),
      close,
    );

    const main = element('div', 'main');
    main.append(element('div', 'hero-status', error.name));
    if (error.where !== undefined) {
      const title = element(
        'div',
        'hero-title',
        `${PHASE_LABELS[error.where.phase] ?? error.where.phase} · ${error.where.method} `,
      );
      title.append(element('span', 'url', error.where.url));
      main.append(title);
    } else if (error.kind !== 'build') {
      main.append(element('div', 'hero-title', 'in the browser'));
    }
    main.append(element('div', 'exception-value', error.message));
    if (error.count > 1) {
      main.append(element('div', 'repeat', `Happened ${String(error.count)} times.`));
    }

    if (error.kind === 'build') {
      // Some transforms put the code frame in the message and give no line.
      const frame = error.buildFrame?.trim() ?? '';
      const at = error.buildLocation;
      if (frame !== '' || at !== undefined) {
        main.append(element('hr', 'rule'), element('div', 'section-eyebrow', 'Source'));
      }
      if (frame !== '') main.append(element('div', 'build-frame', frame));
      if (at !== undefined) main.append(this.frameHeader({ name: undefined, ...at }));
    } else {
      const stackSection = element('div');
      main.append(stackSection);
      this.frames(error)
        .then((frames) => {
          this.renderStack(stackSection, frames);
        })
        .catch((failure: unknown) => {
          console.error('reading the stack for the error overlay failed:', failure);
        });
    }

    if (error.componentStack !== undefined && error.componentStack.trim() !== '') {
      main.append(
        element('hr', 'rule'),
        element('div', 'section-eyebrow', 'Component stack'),
        element('div', 'component-stack', error.componentStack.trim()),
      );
    }

    const dismiss = element('button', 'action', 'Dismiss this error');
    dismiss.addEventListener('click', () => {
      this.errors.splice(this.index, 1);
      this.clear([]);
    });
    const copy = element('button', 'action', 'Copy error');
    copy.title = 'Copy the error, its stack and the Spark version';
    copy.addEventListener('click', () => {
      this.copy(error, copy).catch((failure: unknown) => {
        console.error('copying the error failed:', failure);
        copy.textContent = 'Copying failed';
      });
    });
    const reload = element('button', 'action', 'Reload the page');
    reload.addEventListener('click', () => {
      location.reload();
    });
    main.append(element('div', 'actions', copy, dismiss, reload));

    const notice = element('div', 'notice');
    notice.innerHTML =
      'This overlay appears only in <code>spark dev</code>. Esc closes it, ← and → step through the errors, and file names open in your editor.';
    main.append(notice);

    const backdrop = element('div', 'backdrop', element('div', 'panel', topbar, main));
    backdrop.addEventListener('click', (event) => {
      if (event.target === backdrop) this.setOpen(false);
    });
    return backdrop;
  }

  private async copy(error: CollectedError, button: HTMLButtonElement): Promise<void> {
    const frames = error.kind === 'build' ? [] : await this.frames(error);
    await navigator.clipboard.writeText(errorReport(error, frames));
    button.textContent = 'Copied';
    setTimeout(() => {
      button.textContent = 'Copy error';
    }, 2000);
  }

  private frameHeader(frame: {
    name: string | undefined;
    file: string;
    line?: number | undefined;
    column?: number | undefined;
  }): HTMLDivElement {
    const file = element('button', 'frame-file', displayFile(frame.file));
    file.title = 'Open in the editor';
    file.addEventListener('click', () => {
      openInEditor(frame.file, frame.line ?? 1, frame.column ?? 1);
    });
    return element(
      'div',
      'frame-header',
      frame.name === undefined ? null : element('span', 'frame-name', frame.name),
      file,
      frame.line === undefined
        ? null
        : element('span', 'frame-loc', `${String(frame.line)}:${String(frame.column ?? 1)}`),
    );
  }

  private renderStack(section: HTMLElement, frames: Frame[]): void {
    const own = frames.filter((frame) => isApplicationFrame(frame, FRAMEWORK_PATHS));
    const framework = frames.filter((frame) => !isApplicationFrame(frame, FRAMEWORK_PATHS));
    section.append(element('hr', 'rule'), element('div', 'section-eyebrow', 'Stack'));
    const list = element('ol', 'traceback');
    own.forEach((frame, position) => {
      const card = element(
        'li',
        position === 0 ? 'frame frame--error' : 'frame',
        this.frameHeader(frame),
      );
      list.append(card);
      if (position === 0) {
        sourceAround(frame)
          .then((source) => {
            if (source !== undefined) card.append(this.context(source));
          })
          .catch((failure: unknown) => {
            console.error('reading the source for the error overlay failed:', failure);
          });
      }
    });
    if (own.length === 0 && framework.length === 0) {
      section.append(element('div', 'repeat', 'The error carries no stack.'));
    }
    section.append(list);
    if (framework.length > 0) {
      const toggle = element(
        'button',
        'toggle',
        `${this.showFramework ? 'Hide' : 'Show'} ${String(framework.length)} framework ${framework.length === 1 ? 'frame' : 'frames'}`,
      );
      toggle.addEventListener('click', () => {
        this.showFramework = !this.showFramework;
        this.render();
      });
      section.append(toggle);
      if (this.showFramework) {
        const hidden = element('ol', 'traceback framework');
        for (const frame of framework)
          hidden.append(element('li', 'frame', this.frameHeader(frame)));
        section.append(hidden);
      }
    }
  }

  private context(source: Source): HTMLDivElement {
    const block = element('div', 'context');
    const first = Math.max(1, source.line - 4);
    const last = Math.min(source.lines.length, source.line + 4);
    for (let number = first; number <= last; number += 1) {
      block.append(
        element(
          'div',
          number === source.line ? 'context-line current' : 'context-line',
          element('span', 'context-number', String(number)),
          element('span', 'context-code', source.lines[number - 1] ?? ''),
        ),
      );
    }
    return block;
  }
}

function describe(error: unknown): { name: string; message: string; stack: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack ?? '' };
  }
  return { name: 'Error', message: String(error), stack: '' };
}

let overlay: Overlay | undefined;

function current(): Overlay {
  overlay ??= new Overlay();
  return overlay;
}

/** Show an error from the browser: thrown, rejected or reported by React. */
export function reportClientError(error: unknown, kind: ErrorKind, componentStack?: string): void {
  const shown = kind === 'runtime' || kind === 'rejection';
  const described = describe(error);
  // React reports a mismatch as a recoverable error; it is worth its own name.
  const hydration = kind === 'recoverable' && /hydrat/i.test(described.message);
  current().add(
    {
      ...described,
      ...(hydration ? { name: 'Hydration mismatch' } : {}),
      kind: hydration ? 'hydration' : kind,
      ...(componentStack === undefined ? {} : { componentStack }),
    },
    shown,
  );
}

function reportServer(report: ServerErrorReport): void {
  current().add(
    {
      kind: 'server',
      name: report.name,
      message: report.message,
      stack: report.stack,
      where: { phase: report.phase, method: report.method, url: report.url },
    },
    true,
  );
}

type BuildError = {
  message?: string;
  stack?: string;
  frame?: string;
  id?: string;
  plugin?: string;
  loc?: { file?: string; line?: number; column?: number };
};

/** Collect the page's errors from now on, and those that arrived with it. */
export function installDevOverlay(): void {
  const server =
    (globalThis as { __sparkServerErrors?: ServerErrorReport[] }).__sparkServerErrors ?? [];
  for (const report of server) reportServer(report);

  window.addEventListener('error', (event) => {
    reportClientError(event.error ?? event.message, 'runtime');
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportClientError(event.reason, 'rejection');
  });

  const hot = import.meta.hot;
  if (hot === undefined) return;
  hot.on('spark:server-error', (report: ServerErrorReport) => {
    reportServer(report);
  });
  hot.on('vite:error', (payload: { err: BuildError }) => {
    const error = payload.err;
    const file = error.loc?.file ?? error.id;
    current().add(
      {
        kind: 'build',
        name: error.plugin === undefined ? 'Build error' : `Build error in ${error.plugin}`,
        message: error.message ?? 'The build failed',
        stack: error.stack ?? '',
        ...(error.frame === undefined ? {} : { buildFrame: error.frame }),
        ...(file === undefined
          ? {}
          : {
              buildLocation: {
                file,
                ...(error.loc?.line === undefined ? {} : { line: error.loc.line }),
                ...(error.loc?.column === undefined ? {} : { column: error.loc.column }),
              },
            }),
      },
      true,
    );
  });
  // A change may have fixed what failed; anything still broken reports again.
  const fixed = (): void => {
    current().clear(['build', 'server']);
  };
  hot.on('vite:afterUpdate', fixed);
  hot.on('rsc:update', fixed);
}
