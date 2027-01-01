#!/usr/bin/env node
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

// How the CLI reports its work: the steps of a command, listed up front and
// ticked off as they finish. On a terminal the list is redrawn in place, with
// a spinner on the running step; without one, each step is a line once it is
// done. What the tools print meanwhile is kept, and shown only for a step that
// fails or with `--verbose`.

import { styleText } from 'node:util';

type Style = Parameters<typeof styleText>[0];

// Built from its character code: the lint rules refuse control characters in literals.
export const COLOUR_CODE = new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, 'g');

/** `text` cut to `width` characters, marked where it was cut. */
function shorten(text: string, width: number): string {
  return text.length > width ? `${text.slice(0, Math.max(width - 1, 1))}…` : text;
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const LABEL_WIDTH = 30;
// Beyond this many kinds, a step's warnings are counted rather than listed.
const SHOWN_WARNINGS = 6;

/**
 * Whether to colour what goes to `stream`. Decided here rather than left to
 * Node, whose guess from the terminal type can turn colour off in terminals
 * that show it fine. NO_COLOR and FORCE_COLOR are the usual ways to say otherwise.
 */
function colourFor(stream: NodeJS.WriteStream): boolean {
  const force = process.env['FORCE_COLOR'];
  if (force !== undefined && force !== '0') return true;
  return stream.isTTY && (process.env['NO_COLOR'] ?? '') === '';
}

function paint(colour: boolean, style: Style, text: string): string {
  return colour ? styleText(style, text, { validateStream: false }) : text;
}

/** What `spark dev` logs for a request it handed to the server. */
export function requestLine(request: {
  method: string;
  path: string;
  status: number;
  milliseconds: number;
  /** Shown after the time: what kind of request it was, for those that are not page loads. */
  kind?: string;
}): string {
  const colour = colourFor(process.stdout);
  const status = String(request.status);
  const painted =
    request.status >= 500
      ? paint(colour, 'red', status)
      : request.status >= 400
        ? paint(colour, 'yellow', status)
        : paint(colour, 'green', status);
  const kind = request.kind === undefined ? '' : paint(colour, 'dim', ` (${request.kind})`);
  return ` ${request.method} ${request.path} ${painted} in ${duration(request.milliseconds)}${kind}`;
}

/** How long something took, as a person reads it: `340 ms`, `12.4 s`, `3 min 2 s`. */
export function duration(milliseconds: number): string {
  if (milliseconds < 1000) return `${String(Math.round(milliseconds))} ms`;
  const seconds = milliseconds / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes)} min ${String(Math.round(seconds - minutes * 60))} s`;
}

/** What the work of a step can tell the person watching. */
export type Step = {
  /** Shown beside the running step, such as what is being compiled. */
  detail(text: string): void;
  /** A tool's output: kept to show if the step fails. */
  record(text: string): void;
  /** Listed after the steps. */
  warn(text: string): void;
};

type Task = {
  label: string;
  state: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  detail: string;
  started: number;
  /** Beside the label once the task is over: what came of it and how long it took. */
  note: string;
  recorded: string[];
  warnings: string[];
};

export class Progress {
  readonly #stream: NodeJS.WriteStream;
  readonly #verbose: boolean;
  readonly #interactive: boolean;
  readonly #colour: boolean;
  #write: (text: string) => void;
  #tasks: Task[] = [];
  #current: Task | undefined;
  #drawn = 0;
  #frame = 0;
  #timer: NodeJS.Timeout | undefined;
  #release: (() => void) | undefined;

  constructor(options: { verbose?: boolean; stream?: NodeJS.WriteStream } = {}) {
    this.#stream = options.stream ?? process.stdout;
    this.#verbose = options.verbose === true;
    this.#interactive = this.#stream.isTTY && process.env['CI'] === undefined && !this.#verbose;
    this.#colour = colourFor(this.#stream);
    const stream = this.#stream;
    this.#write = (text) => {
      stream.write(text);
    };
  }

  style(style: Style, text: string): string {
    return paint(this.#colour, style, text);
  }

  line(text = ''): void {
    this.#write(`${text}\n`);
  }

  /** The command's heading: `✦ Spark 1.2.0 (dev)`. */
  heading(version: string, command: string): void {
    this.line(
      `${this.style('magenta', '✦')} ${this.style('bold', `Spark ${version}`)} ${this.style('dim', `(${command})`)}`,
    );
  }

  /** A fact about the run under the heading, such as `- Local:  http://localhost:3000`. */
  fact(label: string, value: string): void {
    this.line(`${this.style('dim', '-')} ${`${label}:`.padEnd(14)}${value}`);
  }

  /**
   * Announce the steps about to run. Until `end`, everything written to the
   * terminal belongs to the running step.
   */
  begin(labels: readonly string[]): void {
    this.#tasks = labels.map((label) => ({
      label,
      state: 'pending',
      detail: '',
      started: 0,
      note: '',
      recorded: [],
      warnings: [],
    }));
    this.#drawn = 0;
    if (this.#verbose) return;
    this.#release = this.#capture();
    if (this.#interactive) {
      this.#draw();
      this.#timer = setInterval(() => {
        this.#draw();
      }, 80);
    }
  }

  /** Run the step `label`; `summary` describes its result beside its duration. */
  async step<T>(
    label: string,
    work: (step: Step) => Promise<T>,
    summary?: (result: T) => string | undefined,
  ): Promise<T> {
    const task = this.#task(label);
    task.state = 'running';
    task.started = performance.now();
    this.#current = task;
    if (this.#verbose) this.line(this.style('dim', `${label}…`));
    const step: Step = {
      detail: (text) => {
        task.detail = text;
      },
      record: (text) => {
        if (this.#verbose) this.#write(text.endsWith('\n') ? text : `${text}\n`);
        else task.recorded.push(text);
      },
      warn: (text) => {
        if (this.#verbose) this.line(text);
        else if (!task.warnings.includes(text)) task.warnings.push(text);
      },
    };
    const restoreConsole = this.#verbose ? () => {} : captureConsole(step);
    try {
      const result = await work(step);
      task.state = 'done';
      task.note = [summary?.(result), duration(performance.now() - task.started)]
        .filter(Boolean)
        .join(' · ');
      this.#settled(task);
      return result;
    } catch (error) {
      task.state = 'failed';
      task.note = duration(performance.now() - task.started);
      this.#settled(task);
      throw error;
    } finally {
      restoreConsole();
      this.#current = undefined;
    }
  }

  /** A step that is not run, and why. */
  skip(label: string, reason: string): void {
    const task = this.#task(label);
    task.state = 'skipped';
    task.note = reason;
    this.#settled(task);
  }

  /**
   * Stop reporting progress: the list in its final state, then the steps'
   * warnings, and the output of a step that failed.
   */
  end(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
    if (this.#interactive) this.#draw();
    this.#release?.();
    this.#release = undefined;
    for (const task of this.#tasks) this.#warnings(task);
    const failed = this.#tasks.find((task) => task.state === 'failed');
    if (failed !== undefined && failed.recorded.length > 0) {
      this.line();
      this.#write(failed.recorded.join('').replace(/\n*$/, '\n'));
    }
  }

  #task(label: string): Task {
    const task = this.#tasks.find((candidate) => candidate.label === label);
    if (task === undefined) throw new Error(`"${label}" is not one of the announced steps`);
    return task;
  }

  /** Without a terminal, a step is reported once, when it is over. */
  #settled(task: Task): void {
    if (!this.#interactive) this.line(this.#describe(task));
  }

  #describe(task: Task): string {
    const label = task.label.padEnd(LABEL_WIDTH);
    switch (task.state) {
      case 'pending':
        return this.style('dim', `○ ${task.label}`);
      case 'running': {
        const glyph = this.style('cyan', FRAMES[this.#frame % FRAMES.length] ?? '');
        const elapsed = duration(performance.now() - task.started);
        // Bounded, so the line fits a terminal and the list redraws in place
        const detail = task.detail.length > 28 ? `${task.detail.slice(0, 27)}…` : task.detail;
        return `${glyph} ${label} ${this.style('dim', [elapsed, detail].filter(Boolean).join(' · '))}`;
      }
      case 'done':
        return `${this.style('green', '✓')} ${label} ${this.style('dim', task.note)}`;
      case 'failed':
        return `${this.style('red', '✗')} ${label} ${this.style('dim', task.note)}`;
      case 'skipped':
        return `${this.style('yellow', '–')} ${label} ${this.style('dim', task.note)}`;
    }
  }

  #draw(): void {
    const lines = this.#tasks.map((task) => this.#describe(task));
    // Back to the first line of the list, then each line cleared and rewritten
    const up = this.#drawn > 0 ? `\u001b[${String(this.#drawn)}F` : '';
    this.#write(`${up}${lines.map((line) => `\u001b[2K${line}\n`).join('')}`);
    this.#drawn = lines.length;
    this.#frame += 1;
  }

  #warnings(task: Task): void {
    if (task.warnings.length === 0) return;
    // Tools repeat a warning for every file it concerns: one line per kind,
    // with how often it came, its first line only (`--verbose` has the rest)
    const kinds = new Map<string, { first: string; count: number }>();
    for (const warning of task.warnings) {
      // Colour codes would hide the kind; a `[plugin name]` line only says who warned
      const lines = warning
        .replace(COLOUR_CODE, '')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !/^\[plugin [^\]]+\]$/.test(line));
      const first = shorten(lines[0] ?? '', (this.#stream.columns || 100) - 12);
      const kind = /^\[([A-Z_]+)\]/.exec(first)?.[1] ?? first;
      const known = kinds.get(kind);
      if (known === undefined) kinds.set(kind, { first, count: 1 });
      else known.count += 1;
    }
    this.line();
    this.line(
      this.style(
        'yellow',
        `${task.label}: ${String(task.warnings.length)} warning${task.warnings.length === 1 ? '' : 's'}`,
      ),
    );
    for (const { first, count } of [...kinds.values()].slice(0, SHOWN_WARNINGS)) {
      const times = count > 1 ? this.style('dim', ` (×${String(count)})`) : '';
      this.line(`  ${this.style('yellow', '!')} ${first}${times}`);
    }
    if (kinds.size > SHOWN_WARNINGS) {
      this.line(this.style('dim', `  and ${String(kinds.size - SHOWN_WARNINGS)} more kinds`));
    }
    this.line(this.style('dim', '  --verbose shows them in full'));
  }

  /**
   * Take over the process's standard output and error: tools write to them
   * directly, which would break the list. What they write goes to the running
   * step, or the last one before it.
   */
  #capture(): () => void {
    const stdout = process.stdout;
    const stderr = process.stderr;
    const originalOut = stdout.write.bind(stdout);
    const originalError = stderr.write.bind(stderr);
    const own = this.#stream === stderr ? originalError : originalOut;
    this.#write = (text) => {
      own(text);
    };
    const divert = (chunk: unknown, ...rest: unknown[]): boolean => {
      const task =
        this.#current ?? this.#tasks.findLast((candidate) => candidate.state !== 'pending');
      const text =
        typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
      task?.recorded.push(text);
      const callback = rest.find((argument) => typeof argument === 'function');
      if (typeof callback === 'function') (callback as () => void)();
      return true;
    };
    // Takes every form of the overloaded `write`, and ignores the encoding
    stdout.write = divert;
    stderr.write = divert;
    return () => {
      stdout.write = originalOut;
      stderr.write = originalError;
      const stream = this.#stream;
      this.#write = (text) => {
        stream.write(text);
      };
    };
  }
}

/** Route what is written to the console while a step runs into the step. */
function captureConsole(step: Step): () => void {
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };
  const text = (values: unknown[]): string =>
    `${values.map((value) => (typeof value === 'string' ? value : String(value))).join(' ')}\n`;
  console.log = (...values: unknown[]) => {
    step.record(text(values));
  };
  console.info = console.log;
  console.warn = (...values: unknown[]) => {
    step.warn(text(values).trimEnd());
  };
  console.error = console.log;
  return () => {
    Object.assign(console, original);
  };
}
