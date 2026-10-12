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

use crate::bridge::{BridgeRequest, PendingResponse, RequestBody};
use crate::runtime::{EntryExports, RuntimeSettings, SparkRuntime, TerminationHandle};

/// How often the watchdog looks at the isolates.
const WATCHDOG_INTERVAL: Duration = Duration::from_millis(100);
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
}

impl PoolConfig {
    pub fn new(size: usize, bundle_root: impl Into<PathBuf>, entry: impl Into<PathBuf>) -> Self {
        Self {
            size,
            bundle_root: bundle_root.into(),
            entry: entry.into(),
            settings: RuntimeSettings::default(),
            max_blocking: Duration::from_secs(10),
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
    in_flight: Arc<AtomicUsize>,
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
        let epoch = Instant::now();
        let mut workers = Vec::with_capacity(config.size);
        let mut exports = EntryExports::default();
        for index in 0..config.size {
            let (worker, loaded) = spawn_worker(index, config, epoch)?;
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
                move || watch(&watched, limit, epoch, &stopping)
            })
            .map_err(|source| PoolError::Spawn {
                index: config.size,
                source,
            })?;

        Ok(Self {
            workers,
            exports,
            next: AtomicUsize::new(0),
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
            .map(|worker| worker.health.in_flight.load(Ordering::Relaxed))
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
        let index = self.least_loaded();
        let worker = self.workers.get(index).ok_or(PoolError::Empty)?;
        worker.health.in_flight.fetch_add(1, Ordering::Relaxed);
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
            worker.health.in_flight.fetch_sub(1, Ordering::Relaxed);
            return Err(PoolError::Stopped(index));
        }
        receive
            .await
            .map_err(|_| PoolError::Stopped(index))?
            .map_err(PoolError::Dispatch)
    }
}

impl RuntimePool {
    /// The isolate with the fewest requests in flight. The scan starts at a
    /// rotating position so ties are shared out rather than always going to
    /// the first isolate.
    fn least_loaded(&self) -> usize {
        let count = self.workers.len();
        let start = self.next.fetch_add(1, Ordering::Relaxed) % count;
        (0..count)
            .map(|offset| (start + offset) % count)
            .min_by_key(|&index| {
                self.workers.get(index).map_or(usize::MAX, |worker| {
                    worker.health.in_flight.load(Ordering::Relaxed)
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

fn watch(workers: &[Arc<Health>], limit: Duration, epoch: Instant, stopping: &AtomicBool) {
    let limit = u64::try_from(limit.as_millis()).unwrap_or(u64::MAX);
    while !stopping.load(Ordering::Acquire) {
        std::thread::sleep(WATCHDOG_INTERVAL);
        let now = elapsed_millis(epoch);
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
) -> Result<(Worker, EntryExports), PoolError> {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let (ready, started) = std::sync::mpsc::channel();
    let health = Arc::new(Health::default());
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
}

/// Marks a stretch of JavaScript execution for the watchdog.
struct Turn<'a> {
    health: &'a Health,
}

impl<'a> Turn<'a> {
    fn begin(health: &'a Health, epoch: Instant) -> Self {
        health
            .turn_started
            .store(elapsed_millis(epoch).saturating_add(1), Ordering::Release);
        Self { health }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.health.turn_started.store(0, Ordering::Release);
    }
}

async fn serve_jobs(
    runtime: &mut SparkRuntime,
    receiver: &mut mpsc::UnboundedReceiver<Job>,
    health: &Health,
    epoch: Instant,
) -> Outcome {
    let mut busy = false;
    loop {
        let event = {
            // Each poll of the event loop is one stretch of JavaScript; it is
            // timed so the watchdog can tell a stuck isolate from a busy one.
            let mut event_loop = std::pin::pin!(runtime.run_event_loop());
            std::future::poll_fn(|context| {
                if let Poll::Ready(job) = receiver.poll_recv(context) {
                    return Poll::Ready(job.map_or(Event::Closed, Event::Job));
                }
                if busy {
                    let _turn = Turn::begin(health, epoch);
                    if let Poll::Ready(settled) = event_loop.as_mut().poll(context) {
                        return Poll::Ready(Event::Settled(settled));
                    }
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
                    health.in_flight.fetch_sub(1, Ordering::Relaxed);
                }
                if job
                    .reply
                    .send(pending.map_err(|error| error.to_string()))
                    .is_err()
                {
                    tracing::debug!("a request was abandoned before it was dispatched");
                }
                busy = true;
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
