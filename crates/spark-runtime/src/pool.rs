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

//! A fixed set of isolate threads that share the incoming requests.
//!
//! V8 isolates are bound to the thread that created them, so each runtime gets
//! a thread of its own with a single-threaded tokio runtime. Requests reach it
//! over a channel; between requests the thread keeps the event loop turning so
//! responses already in flight continue to stream.
//!
//! An isolate that is stuck — one turn of JavaScript running past the
//! blocking limit — is terminated by a watchdog thread, and one that ran out
//! of heap terminates itself. Either way the thread replaces its runtime with
//! a fresh one and carries on; requests that were in flight on it fail.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, oneshot};

use crate::bridge::{BridgeRequest, Load, PendingResponse, RequestBody};
use crate::runtime::{EntryExports, RuntimeSettings, SparkRuntime, TerminationHandle};

/// How often the watchdog looks at the isolates.
const WATCHDOG_INTERVAL: Duration = Duration::from_millis(25);
/// An isolate that ran JavaScript for more than this share of the last
/// watchdog interval has no time to spare for more requests.
const SATURATED: f64 = 0.9;
/// How many requests a saturated isolate keeps working on, so it never idles
/// while requests wait.
const SATURATED_REQUESTS: usize = 4;
/// How often a waiting request looks again, should no wake-up reach it.
const ADMISSION_RECHECK: Duration = Duration::from_millis(5);
/// How long an isolate must have nothing to do before it gives memory back.
const IDLE_BEFORE_COLLECTING: Duration = Duration::from_secs(1);
/// Below this heap size, an idle isolate keeps what it has.
const COLLECT_ABOVE_BYTES: usize = 32 * 1024 * 1024;
/// How long a thread waits before retrying a runtime that failed to load.
const RELOAD_BACKOFF: Duration = Duration::from_millis(500);

#[derive(Debug, Clone)]
pub struct PoolConfig {
    pub size: usize,
    pub bundle_root: PathBuf,
    pub entry: PathBuf,
    pub settings: RuntimeSettings,
    /// The longest one uninterrupted stretch of JavaScript may run before the
    /// isolate is terminated.
    pub max_blocking: Duration,
    /// Hold requests back from isolates that are busy with JavaScript all
    /// the time, beyond a few each, instead of handing every request over at
    /// once. Many renders sharing a saturated isolate only make each slower
    /// and keep all their memory alive together.
    pub admission: bool,
}

impl PoolConfig {
    pub fn new(size: usize, bundle_root: impl Into<PathBuf>, entry: impl Into<PathBuf>) -> Self {
        Self {
            size,
            bundle_root: bundle_root.into(),
            entry: entry.into(),
            settings: RuntimeSettings::default(),
            max_blocking: Duration::from_secs(10),
            admission: true,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PoolError {
    #[error("the runtime pool needs at least one isolate")]
    Empty,
    #[error("starting isolate {index}: {message}")]
    Startup { index: usize, message: String },
    #[error("isolate {index} could not be spawned: {source}")]
    Spawn {
        index: usize,
        #[source]
        source: std::io::Error,
    },
    #[error("isolate {0} has stopped")]
    Stopped(usize),
    #[error("dispatching a request failed: {0}")]
    Dispatch(String),
}

struct Job {
    request: BridgeRequest,
    body: Option<RequestBody>,
    reply: oneshot::Sender<Result<PendingResponse, String>>,
}

/// What the watchdog needs to know about one isolate thread.
#[derive(Default)]
struct Health {
    /// When the current turn of JavaScript began, in milliseconds since the
    /// pool started, plus one; zero while no JavaScript is running.
    turn_started: AtomicU64,
    /// Set by the watchdog when it terminated this isolate.
    terminated: AtomicBool,
    handle: Mutex<Option<TerminationHandle>>,
    replacements: AtomicU64,
    /// Requests handed to this isolate that have not finished responding.
    in_flight: Arc<Load>,
    /// Microseconds spent running JavaScript, ever.
    busy_micros: AtomicU64,
    /// Whether JavaScript kept the isolate busy for most of the last interval.
    saturated: AtomicBool,
    /// Whether the isolate has had nothing to do for a while, which leaves
    /// its compiled code and caches cold and its heap collected.
    rested: AtomicBool,
}

struct Worker {
    jobs: mpsc::UnboundedSender<Job>,
    health: Arc<Health>,
    thread: Option<JoinHandle<()>>,
}

pub struct RuntimePool {
    workers: Vec<Worker>,
    exports: EntryExports,
    next: AtomicUsize,
    /// Told when a request ends or an isolate has time again.
    room: Option<Arc<tokio::sync::Notify>>,
    /// Requests waiting for room line up here, first come first served; only
    /// the first of them waits for room itself.
    queue: tokio::sync::Mutex<()>,
    waiting: AtomicUsize,
    watchdog: Option<JoinHandle<()>>,
    stopping: Arc<AtomicBool>,
}

impl RuntimePool {
    /// Start every isolate and load the application into it. Returns only once
    /// all of them are ready, so a broken bundle fails startup instead of the
    /// first request.
    pub fn start(config: &PoolConfig) -> Result<Self, PoolError> {
        if config.size == 0 {
            return Err(PoolError::Empty);
        }
        apply_v8_flags();
        let epoch = Instant::now();
        let room = config
            .admission
            .then(|| Arc::new(tokio::sync::Notify::new()));
        let mut workers = Vec::with_capacity(config.size);
        let mut exports = EntryExports::default();
        for index in 0..config.size {
            let (worker, loaded) = spawn_worker(index, config, epoch, room.clone())?;
            workers.push(worker);
            exports = loaded;
        }

        let stopping = Arc::new(AtomicBool::new(false));
        let watched: Vec<Arc<Health>> = workers
            .iter()
            .map(|worker| Arc::clone(&worker.health))
            .collect();
        let watchdog = std::thread::Builder::new()
            .name("spark-watchdog".to_owned())
            .spawn({
                let stopping = Arc::clone(&stopping);
                let limit = config.max_blocking;
                let room = room.clone();
                move || watch(&watched, limit, epoch, &stopping, room.as_deref())
            })
            .map_err(|source| PoolError::Spawn {
                index: config.size,
                source,
            })?;

        Ok(Self {
            workers,
            exports,
            next: AtomicUsize::new(0),
            room: room.clone(),
            queue: tokio::sync::Mutex::new(()),
            waiting: AtomicUsize::new(0),
            watchdog: Some(watchdog),
            stopping,
        })
    }

    /// The route files the application's entry module listed.
    pub fn route_files(&self) -> Option<&[String]> {
        self.exports.route_files.as_deref()
    }

    /// Everything the application's entry module exported for the server.
    pub fn exports(&self) -> &EntryExports {
        &self.exports
    }

    pub fn size(&self) -> usize {
        self.workers.len()
    }

    /// Requests the isolates are handling right now.
    pub fn in_flight(&self) -> usize {
        self.workers
            .iter()
            .map(|worker| worker.health.in_flight.current())
            .sum()
    }

    /// How often the isolates have been replaced since the pool started.
    pub fn replacements(&self) -> u64 {
        self.workers
            .iter()
            .map(|worker| worker.health.replacements.load(Ordering::Relaxed))
            .sum()
    }

    pub async fn dispatch(
        &self,
        request: BridgeRequest,
        body: Option<RequestBody>,
    ) -> Result<PendingResponse, PoolError> {
        let index = self.admit().await;
        let worker = self.workers.get(index).ok_or(PoolError::Empty)?;
        worker.health.in_flight.started();
        let (reply, receive) = oneshot::channel();
        if worker
            .jobs
            .send(Job {
                request,
                body,
                reply,
            })
            .is_err()
        {
            worker.health.in_flight.finished(1);
            return Err(PoolError::Stopped(index));
        }
        receive
            .await
            .map_err(|_| PoolError::Stopped(index))?
            .map_err(PoolError::Dispatch)
    }
}

impl RuntimePool {
    /// The isolate to hand the next request to, once one has room: one with
    /// time to spare, or a saturated one working on fewer than a few.
    async fn admit(&self) -> usize {
        let Some(room) = &self.room else {
            return self.least_loaded();
        };
        // Nobody waiting: a request with room goes straight through.
        if self.waiting.load(Ordering::Acquire) == 0 {
            let index = self.least_loaded();
            if self.has_room(index) {
                return index;
            }
        }
        self.waiting.fetch_add(1, Ordering::AcqRel);
        let _turn = self.queue.lock().await;
        let index = loop {
            let index = self.least_loaded();
            if self.has_room(index) {
                break index;
            }
            // A wake-up can come between the check and the wait; looking
            // again shortly makes up for it.
            if tokio::time::timeout(ADMISSION_RECHECK, room.notified())
                .await
                .is_err()
            {
                continue;
            }
        };
        self.waiting.fetch_sub(1, Ordering::AcqRel);
        index
    }

    fn has_room(&self, index: usize) -> bool {
        self.workers.get(index).is_none_or(|worker| {
            !worker.health.saturated.load(Ordering::Acquire)
                || worker.health.in_flight.current() < SATURATED_REQUESTS
        })
    }

    /// The isolate with the fewest requests in flight, preferring those with
    /// time to spare, then those that have not rested: light traffic stays on
    /// the isolates it keeps warm instead of visiting each in turn and finding
    /// it cold. The scan starts at a rotating position so remaining ties are
    /// shared out rather than always going to the first isolate.
    fn least_loaded(&self) -> usize {
        let count = self.workers.len();
        let start = self.next.fetch_add(1, Ordering::Relaxed) % count;
        (0..count)
            .map(|offset| (start + offset) % count)
            .min_by_key(|&index| {
                self.workers
                    .get(index)
                    .map_or((true, usize::MAX, true), |worker| {
                        (
                            worker.health.saturated.load(Ordering::Relaxed),
                            worker.health.in_flight.current(),
                            worker.health.rested.load(Ordering::Relaxed),
                        )
                    })
            })
            .unwrap_or(start)
    }
}

impl Drop for RuntimePool {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        // A thread stuck in JavaScript would never see its channel close, and
        // the watchdog is stopping, so every isolate is interrupted first.
        for worker in &self.workers {
            let handle = match worker.health.handle.lock() {
                Ok(handle) => handle.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            };
            if let Some(handle) = handle {
                worker.health.terminated.store(true, Ordering::Release);
                handle.terminate();
            }
        }
        for worker in &mut self.workers {
            // Closing the channel is what tells the thread to finish.
            let (closed, _) = mpsc::unbounded_channel();
            drop(std::mem::replace(&mut worker.jobs, closed));
            if let Some(thread) = worker.thread.take()
                && thread.join().is_err()
            {
                tracing::error!("an isolate thread panicked while shutting down");
            }
        }
        if let Some(watchdog) = self.watchdog.take()
            && watchdog.join().is_err()
        {
            tracing::error!("the watchdog thread panicked");
        }
    }
}

fn watch(
    workers: &[Arc<Health>],
    limit: Duration,
    epoch: Instant,
    stopping: &AtomicBool,
    room: Option<&tokio::sync::Notify>,
) {
    let limit = u64::try_from(limit.as_millis()).unwrap_or(u64::MAX);
    let mut busy_before: Vec<u64> = workers
        .iter()
        .map(|health| health.busy_micros.load(Ordering::Relaxed))
        .collect();
    let mut measured = Instant::now();
    while !stopping.load(Ordering::Acquire) {
        std::thread::sleep(WATCHDOG_INTERVAL);
        let now = elapsed_millis(epoch);
        let interval = measured.elapsed().as_micros().max(1) as f64;
        measured = Instant::now();
        let mut freed = false;
        for (health, before) in workers.iter().zip(busy_before.iter_mut()) {
            let mut busy = health.busy_micros.load(Ordering::Relaxed);
            // A stretch still running counts up to now.
            let running = health.turn_started.load(Ordering::Acquire);
            if running != 0 {
                busy += now.saturating_sub(running - 1) * 1000;
            }
            let share = busy.saturating_sub(*before) as f64 / interval;
            *before = health.busy_micros.load(Ordering::Relaxed);
            let saturated = share > SATURATED;
            if health.saturated.swap(saturated, Ordering::AcqRel) && !saturated {
                freed = true;
            }
        }
        if freed && let Some(room) = room {
            room.notify_waiters();
        }
        for (index, health) in workers.iter().enumerate() {
            let started = health.turn_started.load(Ordering::Acquire);
            if started == 0 || now.saturating_sub(started - 1) <= limit {
                continue;
            }
            let handle = match health.handle.lock() {
                Ok(handle) => handle.clone(),
                Err(poisoned) => poisoned.into_inner().clone(),
            };
            if let Some(handle) = handle
                && !health.terminated.swap(true, Ordering::AcqRel)
            {
                tracing::error!(
                    isolate = index,
                    limit_ms = limit,
                    "terminating JavaScript that ran past the blocking limit"
                );
                handle.terminate();
            }
        }
    }
}

fn elapsed_millis(epoch: Instant) -> u64 {
    u64::try_from(epoch.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn spawn_worker(
    index: usize,
    config: &PoolConfig,
    epoch: Instant,
    room: Option<Arc<tokio::sync::Notify>>,
) -> Result<(Worker, EntryExports), PoolError> {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let (ready, started) = std::sync::mpsc::channel();
    let health = Arc::new(Health {
        in_flight: Arc::new(Load::new(room)),
        ..Health::default()
    });
    let thread = std::thread::Builder::new()
        .name(format!("spark-isolate-{index}"))
        .spawn({
            let config = config.clone();
            let health = Arc::clone(&health);
            move || run_worker(index, &config, &health, epoch, receiver, &ready)
        })
        .map_err(|source| PoolError::Spawn { index, source })?;
    match started.recv() {
        Ok(Ok(files)) => Ok((
            Worker {
                jobs,
                health,
                thread: Some(thread),
            },
            files,
        )),
        Ok(Err(message)) => Err(PoolError::Startup { index, message }),
        Err(_) => Err(PoolError::Startup {
            index,
            message: "the isolate thread exited during startup".to_owned(),
        }),
    }
}

fn run_worker(
    index: usize,
    config: &PoolConfig,
    health: &Health,
    epoch: Instant,
    mut receiver: mpsc::UnboundedReceiver<Job>,
    ready: &std::sync::mpsc::Sender<Result<EntryExports, String>>,
) {
    let executor = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(executor) => executor,
        Err(error) => {
            report_startup(
                ready,
                Err(format!("building the thread's executor: {error}")),
            );
            return;
        }
    };
    executor.block_on(async move {
        let mut runtime = match load(config, health).await {
            Ok(runtime) => runtime,
            Err(message) => {
                report_startup(ready, Err(message));
                return;
            }
        };
        report_startup(ready, Ok(runtime.exports().clone()));
        loop {
            match serve_jobs(&mut runtime, &mut receiver, health, epoch).await {
                Outcome::Closed => break,
                Outcome::Broken(reason) => {
                    tracing::error!(isolate = index, reason, "replacing the isolate");
                    // Dropping the old runtime ends every exchange still open
                    // in it, so those requests fail instead of hanging.
                    drop(runtime);
                    runtime = replace(index, config, health).await;
                    health.replacements.fetch_add(1, Ordering::Relaxed);
                }
            }
        }
    });
}

async fn load(config: &PoolConfig, health: &Health) -> Result<SparkRuntime, String> {
    let mut runtime = SparkRuntime::with_bundle(&config.bundle_root, &config.settings)
        .map_err(|error| error.to_string())?;
    let handle = runtime.termination_handle();
    match health.handle.lock() {
        Ok(mut slot) => *slot = Some(handle),
        Err(poisoned) => *poisoned.into_inner() = Some(handle),
    }
    health.terminated.store(false, Ordering::Release);
    runtime.count_load_in(Arc::clone(&health.in_flight));
    runtime
        .load_handler(&config.entry)
        .await
        .map_err(|error| error.to_string())?;
    Ok(runtime)
}

/// Keep trying until a fresh runtime loads; the bundle loaded at startup, so
/// a failure here is transient (memory pressure, a file being replaced).
async fn replace(index: usize, config: &PoolConfig, health: &Health) -> SparkRuntime {
    loop {
        match load(config, health).await {
            Ok(runtime) => return runtime,
            Err(message) => {
                tracing::error!(
                    isolate = index,
                    message,
                    "a replacement isolate failed to load"
                );
                tokio::time::sleep(RELOAD_BACKOFF).await;
            }
        }
    }
}

fn report_startup(
    ready: &std::sync::mpsc::Sender<Result<EntryExports, String>>,
    outcome: Result<EntryExports, String>,
) {
    if ready.send(outcome).is_err() {
        tracing::error!("the pool stopped waiting for an isolate to start");
    }
}

enum Outcome {
    Closed,
    Broken(&'static str),
}

enum Event {
    Job(Job),
    Closed,
    Settled(Result<(), crate::runtime::RuntimeError>),
    /// Nothing happened for a while after work.
    Idle,
}

/// Marks a stretch of JavaScript execution for the watchdog.
struct Turn<'a> {
    health: &'a Health,
    began: Instant,
}

impl<'a> Turn<'a> {
    fn begin(health: &'a Health, epoch: Instant) -> Self {
        health
            .turn_started
            .store(elapsed_millis(epoch).saturating_add(1), Ordering::Release);
        Self {
            health,
            began: Instant::now(),
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        let micros = u64::try_from(self.began.elapsed().as_micros()).unwrap_or(u64::MAX);
        self.health.busy_micros.fetch_add(micros, Ordering::Relaxed);
        self.health.turn_started.store(0, Ordering::Release);
    }
}

async fn serve_jobs(
    runtime: &mut SparkRuntime,
    receiver: &mut mpsc::UnboundedReceiver<Job>,
    health: &Health,
    epoch: Instant,
) -> Outcome {
    // A runtime that has not served yet is as cold as one that has rested.
    health.rested.store(true, Ordering::Relaxed);
    let mut busy = false;
    // Set once the isolate has worked since it last gave memory back.
    let mut worked = false;
    loop {
        let event = {
            // Each poll of the event loop is one stretch of JavaScript; it is
            // timed so the watchdog can tell a stuck isolate from a busy one.
            let mut event_loop = std::pin::pin!(runtime.run_event_loop());
            let mut idle = std::pin::pin!(tokio::time::sleep(IDLE_BEFORE_COLLECTING));
            std::future::poll_fn(|context| {
                if let Poll::Ready(job) = receiver.poll_recv(context) {
                    return Poll::Ready(job.map_or(Event::Closed, Event::Job));
                }
                if busy {
                    let _turn = Turn::begin(health, epoch);
                    if let Poll::Ready(settled) = event_loop.as_mut().poll(context) {
                        return Poll::Ready(Event::Settled(settled));
                    }
                } else if worked && idle.as_mut().poll(context).is_ready() {
                    return Poll::Ready(Event::Idle);
                }
                Poll::Pending
            })
            .await
        };
        match event {
            Event::Job(job) => {
                let pending = {
                    let _turn = Turn::begin(health, epoch);
                    runtime.dispatch(job.request, job.body)
                };
                if pending.is_err() {
                    // Nothing was opened, so nothing will close and count it.
                    health.in_flight.finished(1);
                }
                if job
                    .reply
                    .send(pending.map_err(|error| error.to_string()))
                    .is_err()
                {
                    tracing::debug!("a request was abandoned before it was dispatched");
                }
                busy = true;
                worked = true;
                health.rested.store(false, Ordering::Relaxed);
            }
            Event::Idle => {
                worked = false;
                health.rested.store(true, Ordering::Relaxed);
                // A burst of requests leaves the heap grown; with nothing to
                // do for a while, the isolate collects in full and gives the
                // memory back instead of holding it until the next burst.
                let _turn = Turn::begin(health, epoch);
                runtime.release_memory(COLLECT_ABOVE_BYTES);
            }
            Event::Settled(result) => {
                busy = false;
                if health.terminated.load(Ordering::Acquire) {
                    return Outcome::Broken("JavaScript ran past the blocking limit");
                }
                if runtime.heap_exhausted() {
                    return Outcome::Broken("the isolate ran out of heap");
                }
                if let Err(error) = result {
                    tracing::error!(%error, "an uncaught error escaped into the isolate's event loop");
                }
            }
            Event::Closed => return Outcome::Closed,
        }
        if health.terminated.load(Ordering::Acquire) || runtime.heap_exhausted() {
            return Outcome::Broken("the isolate was terminated");
        }
    }
}

/// V8 flags for every isolate, from `SPARK_V8_FLAGS` (space-separated, as
/// `node --v8-options` lists them). V8 takes flags once, before its first
/// isolate, so later pools of the same process keep the first ones.
fn apply_v8_flags() {
    static APPLIED: std::sync::Once = std::sync::Once::new();
    APPLIED.call_once(|| {
        let Ok(flags) = std::env::var("SPARK_V8_FLAGS") else {
            return;
        };
        let arguments: Vec<String> = std::iter::once("spark".to_owned())
            .chain(flags.split_whitespace().map(str::to_owned))
            .collect();
        let unknown = deno_core::v8_set_flags(arguments);
        for flag in unknown.iter().skip(1) {
            tracing::warn!(flag, "V8 does not know this flag from SPARK_V8_FLAGS");
        }
        tracing::info!(flags, "V8 flags set");
    });
}
