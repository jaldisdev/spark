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

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread::JoinHandle;

use tokio::sync::{mpsc, oneshot};

use crate::bridge::{BridgeRequest, PendingResponse, RequestBody};
use crate::runtime::SparkRuntime;

#[derive(Debug, Clone)]
pub struct PoolConfig {
    pub size: usize,
    pub bundle_root: PathBuf,
    pub entry: PathBuf,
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

struct Worker {
    jobs: mpsc::UnboundedSender<Job>,
    thread: Option<JoinHandle<()>>,
}

pub struct RuntimePool {
    workers: Vec<Worker>,
    next: AtomicUsize,
}

impl RuntimePool {
    /// Start every isolate and load the application into it. Returns only once
    /// all of them are ready, so a broken bundle fails startup instead of the
    /// first request.
    pub fn start(config: &PoolConfig) -> Result<Self, PoolError> {
        if config.size == 0 {
            return Err(PoolError::Empty);
        }
        let mut workers = Vec::with_capacity(config.size);
        for index in 0..config.size {
            workers.push(spawn_worker(index, config)?);
        }
        Ok(Self {
            workers,
            next: AtomicUsize::new(0),
        })
    }

    pub fn size(&self) -> usize {
        self.workers.len()
    }

    pub async fn dispatch(
        &self,
        request: BridgeRequest,
        body: Option<RequestBody>,
    ) -> Result<PendingResponse, PoolError> {
        let index = self.next.fetch_add(1, Ordering::Relaxed) % self.workers.len();
        let worker = self.workers.get(index).ok_or(PoolError::Empty)?;
        let (reply, receive) = oneshot::channel();
        worker
            .jobs
            .send(Job {
                request,
                body,
                reply,
            })
            .map_err(|_| PoolError::Stopped(index))?;
        receive
            .await
            .map_err(|_| PoolError::Stopped(index))?
            .map_err(PoolError::Dispatch)
    }
}

impl Drop for RuntimePool {
    fn drop(&mut self) {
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
    }
}

fn spawn_worker(index: usize, config: &PoolConfig) -> Result<Worker, PoolError> {
    let (jobs, receiver) = mpsc::unbounded_channel();
    let (ready, started) = std::sync::mpsc::channel();
    let config = config.clone();
    let thread = std::thread::Builder::new()
        .name(format!("spark-isolate-{index}"))
        .spawn(move || run_worker(&config, receiver, &ready))
        .map_err(|source| PoolError::Spawn { index, source })?;
    match started.recv() {
        Ok(Ok(())) => Ok(Worker {
            jobs,
            thread: Some(thread),
        }),
        Ok(Err(message)) => Err(PoolError::Startup { index, message }),
        Err(_) => Err(PoolError::Startup {
            index,
            message: "the isolate thread exited during startup".to_owned(),
        }),
    }
}

fn run_worker(
    config: &PoolConfig,
    receiver: mpsc::UnboundedReceiver<Job>,
    ready: &std::sync::mpsc::Sender<Result<(), String>>,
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
        let mut runtime = match load(config).await {
            Ok(runtime) => runtime,
            Err(message) => {
                report_startup(ready, Err(message));
                return;
            }
        };
        report_startup(ready, Ok(()));
        serve_jobs(&mut runtime, receiver).await;
    });
}

async fn load(config: &PoolConfig) -> Result<SparkRuntime, String> {
    let mut runtime =
        SparkRuntime::with_bundle(&config.bundle_root).map_err(|error| error.to_string())?;
    runtime
        .load_handler(&config.entry)
        .await
        .map_err(|error| error.to_string())?;
    Ok(runtime)
}

fn report_startup(
    ready: &std::sync::mpsc::Sender<Result<(), String>>,
    outcome: Result<(), String>,
) {
    if ready.send(outcome).is_err() {
        tracing::error!("the pool stopped waiting for an isolate to start");
    }
}

enum Event {
    Job(Job),
    Closed,
    Settled(Result<(), crate::runtime::RuntimeError>),
}

async fn serve_jobs(runtime: &mut SparkRuntime, mut receiver: mpsc::UnboundedReceiver<Job>) {
    let mut busy = false;
    loop {
        let event = tokio::select! {
            job = receiver.recv() => job.map_or(Event::Closed, Event::Job),
            settled = runtime.run_event_loop(), if busy => Event::Settled(settled),
        };
        match event {
            Event::Job(job) => {
                let pending = runtime
                    .dispatch(job.request, job.body)
                    .map_err(|error| error.to_string());
                if job.reply.send(pending).is_err() {
                    tracing::debug!("a request was abandoned before it was dispatched");
                }
                busy = true;
            }
            Event::Settled(Ok(())) => busy = false,
            Event::Settled(Err(error)) => {
                tracing::error!(%error, "an uncaught error escaped into the isolate's event loop");
                busy = false;
            }
            Event::Closed => break,
        }
    }
}
