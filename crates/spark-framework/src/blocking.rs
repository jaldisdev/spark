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

//! A warning for native code that holds a worker thread: a poll of a route
//! handler or middleware that takes longer than a threshold blocks every
//! other request scheduled on that thread meanwhile.
//!
//! Each poll is timed by the code itself rather than by the runtime, whose
//! poll hooks need `--cfg tokio_unstable` in the application's own build. A
//! middleware polls what comes after it within its own poll, so what is
//! timed is a poll's own share: the polls nested in it are taken off, and
//! [`Excluded`] marks code that is not the application's (the rest of the
//! chain), whose time is taken off without being reported.

use std::cell::Cell;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

thread_local! {
    /// How long the polls nested in the one running on this thread took.
    static NESTED: Cell<Duration> = const { Cell::new(Duration::ZERO) };
    /// How many watched polls run on this thread, one inside the other.
    static DEPTH: Cell<usize> = const { Cell::new(0) };
}

/// Run `poll`, and give how long it took and how much of that was its own.
fn timed<T>(poll: impl FnOnce() -> T) -> (T, Duration, Duration) {
    let outer = NESTED.replace(Duration::ZERO);
    let started = Instant::now();
    let result = poll();
    let elapsed = started.elapsed();
    let nested = NESTED.replace(outer + elapsed);
    (result, elapsed, elapsed.saturating_sub(nested))
}

/// A future of the application's native code, whose polls are timed.
pub(crate) struct Watched<F> {
    inner: Pin<Box<F>>,
    label: Arc<str>,
    threshold: Duration,
}

impl<F: Future> Watched<F> {
    pub(crate) fn new(inner: F, label: Arc<str>, threshold: Duration) -> Self {
        Self {
            inner: Box::pin(inner),
            label,
            threshold,
        }
    }
}

impl<F: Future> Future for Watched<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        DEPTH.set(DEPTH.get() + 1);
        let (result, _, own) = timed(|| this.inner.as_mut().poll(context));
        DEPTH.set(DEPTH.get() - 1);
        if own > this.threshold {
            tracing::warn!(
                file = %this.label,
                milliseconds = own.as_millis(),
                "native code held a worker thread for {} ms without yielding, delaying every request scheduled on it; move blocking work (std::thread::sleep, synchronous file or network access, long computations) into tokio::task::spawn_blocking",
                own.as_millis()
            );
        }
        result
    }
}

/// What a watched poll runs that is not the application's own code, such
/// as the rest of the chain a middleware calls: its time is not counted.
pub(crate) struct Excluded<F> {
    inner: Pin<Box<F>>,
}

impl<F: Future> Excluded<F> {
    pub(crate) fn new(inner: F) -> Self {
        Self {
            inner: Box::pin(inner),
        }
    }
}

impl<F: Future> Future for Excluded<F> {
    type Output = F::Output;

    fn poll(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        if DEPTH.get() == 0 {
            return this.inner.as_mut().poll(context);
        }
        // Counted as nested, so the poll around it does not own it; what it
        // does itself is no one's to report.
        let outer = DEPTH.replace(0);
        let (result, _, _) = timed(|| this.inner.as_mut().poll(context));
        DEPTH.set(outer);
        result
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::{Arc, Mutex, PoisonError};

    use super::*;

    #[derive(Clone, Default)]
    struct Captured(Arc<Mutex<Vec<u8>>>);

    impl Write for Captured {
        fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .extend_from_slice(buffer);
            Ok(buffer.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Captured {
        fn text(&self) -> String {
            String::from_utf8_lossy(&self.0.lock().unwrap_or_else(PoisonError::into_inner))
                .into_owned()
        }
    }

    /// Run `future` to completion on this thread, and give what it logged.
    fn logged(future: impl Future<Output = ()>) -> String {
        let captured = Captured::default();
        let writer = captured.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .finish();
        tracing::subscriber::with_default(subscriber, || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_time()
                .build();
            match runtime {
                Ok(runtime) => runtime.block_on(future),
                Err(error) => panic!("no runtime: {error}"),
            }
        });
        captured.text()
    }

    const THRESHOLD: Duration = Duration::from_millis(20);

    async fn blocking() {
        std::thread::sleep(Duration::from_millis(40));
    }

    fn watched<F: Future>(label: &str, inner: F) -> Watched<F> {
        Watched::new(inner, label.into(), THRESHOLD)
    }

    #[test]
    fn a_poll_that_blocks_is_reported_with_its_file() {
        let output = logged(watched("api/slow/route.rs GET", blocking()));
        assert!(output.contains("file=api/slow/route.rs GET"), "{output}");
        assert!(output.contains("without yielding"), "{output}");
    }

    #[test]
    fn waiting_without_blocking_is_not() {
        let output = logged(watched("api/fine/route.rs GET", async {
            tokio::time::sleep(Duration::from_millis(40)).await
        }));
        assert_eq!(output, "");
    }

    #[test]
    fn middleware_is_not_blamed_for_the_chain_it_runs() {
        let output = logged(watched("src/middleware.rs", Excluded::new(blocking())));
        assert_eq!(output, "");
    }

    #[test]
    fn only_the_code_that_blocks_is_reported() {
        let output = logged(watched(
            "src/middleware.rs",
            Excluded::new(watched("api/slow/route.rs GET", blocking())),
        ));
        assert!(output.contains("file=api/slow/route.rs GET"), "{output}");
        assert!(!output.contains("file=src/middleware.rs"), "{output}");
    }
}
