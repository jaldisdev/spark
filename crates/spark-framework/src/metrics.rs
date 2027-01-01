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

//! The framework's own metrics, beside the transport's `spark_http_*`: how
//! long the isolates take, how busy and healthy the pool is, and how the data
//! cache fares. They are registered in the process's default registry, which
//! the metrics endpoint serves.

use std::sync::{Arc, LazyLock, Mutex, PoisonError, Weak};
use std::time::Duration;

use prometheus::core::{Collector, Desc};
use prometheus::proto::MetricFamily;
use prometheus::{HistogramVec, IntCounter, IntCounterVec, IntGauge, histogram_opts, opts};
use spark_runtime::RuntimePool;

fn register<C: Collector + Clone + 'static>(
    name: &str,
    collector: Result<C, prometheus::Error>,
) -> Option<C> {
    let collector = match collector {
        Ok(collector) => collector,
        Err(error) => {
            tracing::error!(%error, name, "a metric could not be created and will not be reported");
            return None;
        }
    };
    if let Err(error) = prometheus::default_registry().register(Box::new(collector.clone())) {
        tracing::error!(%error, name, "a metric could not be registered and will not be reported");
    }
    Some(collector)
}

static RENDER: LazyLock<Option<HistogramVec>> = LazyLock::new(|| {
    register(
        "spark_render_seconds",
        HistogramVec::new(
            histogram_opts!(
                "spark_render_seconds",
                "Time from handing a request to an isolate until its response head, by route",
                vec![
                    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0
                ]
            ),
            &["route"],
        ),
    )
});

static FETCH_CACHE_LOOKUPS: LazyLock<Option<IntCounterVec>> = LazyLock::new(|| {
    register(
        "spark_fetch_cache_lookups_total",
        IntCounterVec::new(
            opts!(
                "spark_fetch_cache_lookups_total",
                "Data cache lookups of fetch, by result: fresh, stale, miss or bypass"
            ),
            &["result"],
        ),
    )
});

static FETCH_CACHE_MEMORY: LazyLock<Option<IntGauge>> = LazyLock::new(|| {
    register(
        "spark_fetch_cache_memory_bytes",
        IntGauge::new(
            "spark_fetch_cache_memory_bytes",
            "Bytes of response bodies the in-memory data cache holds",
        ),
    )
});

/// A request's isolate answered after `elapsed`.
pub(crate) fn rendered(route: &str, elapsed: Duration) {
    if let Some(render) = &*RENDER {
        render
            .with_label_values(&[route])
            .observe(elapsed.as_secs_f64());
    }
}

pub(crate) fn fetch_cache_lookup(result: &str) {
    if let Some(lookups) = &*FETCH_CACHE_LOOKUPS {
        lookups.with_label_values(&[result]).inc();
    }
}

static IMAGE_REQUESTS: LazyLock<Option<IntCounterVec>> = LazyLock::new(|| {
    register(
        "spark_image_requests_total",
        IntCounterVec::new(
            opts!(
                "spark_image_requests_total",
                "Image endpoint requests, by result: hit, miss, passthrough or error"
            ),
            &["result"],
        ),
    )
});

static IMAGE_TRANSFORMS: LazyLock<Option<prometheus::Histogram>> = LazyLock::new(|| {
    register(
        "spark_image_transform_seconds",
        prometheus::Histogram::with_opts(histogram_opts!(
            "spark_image_transform_seconds",
            "Time the image backend took to resize and encode one image",
            vec![0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0]
        )),
    )
});

static IMAGE_CACHE_BYTES: LazyLock<Option<IntGauge>> = LazyLock::new(|| {
    register(
        "spark_image_cache_bytes",
        IntGauge::new(
            "spark_image_cache_bytes",
            "Bytes the resized images on disk take",
        ),
    )
});

pub(crate) fn image_cache_bytes(bytes: u64) {
    if let Some(gauge) = &*IMAGE_CACHE_BYTES {
        gauge.set(i64::try_from(bytes).unwrap_or(i64::MAX));
    }
}

pub(crate) fn image_request(result: &str) {
    if let Some(requests) = &*IMAGE_REQUESTS {
        requests.with_label_values(&[result]).inc();
    }
}

pub(crate) fn image_transformed(duration: Duration) {
    if let Some(transforms) = &*IMAGE_TRANSFORMS {
        transforms.observe(duration.as_secs_f64());
    }
}

pub(crate) fn fetch_cache_memory(bytes: usize) {
    if let Some(memory) = &*FETCH_CACHE_MEMORY {
        memory.set(i64::try_from(bytes).unwrap_or(i64::MAX));
    }
}

/// The isolate pools of the servers in this process, read at scrape time.
struct Pools {
    pools: Mutex<Vec<Weak<RuntimePool>>>,
    isolates: IntGauge,
    in_flight: IntGauge,
    replacements: IntCounter,
    descriptions: Vec<Desc>,
}

impl Pools {
    fn new() -> Result<Self, prometheus::Error> {
        let isolates = IntGauge::new("spark_isolates", "V8 isolates serving requests")?;
        let in_flight = IntGauge::new(
            "spark_isolate_requests_in_flight",
            "Requests the isolates are handling right now",
        )?;
        let replacements = IntCounter::new(
            "spark_isolate_replacements_total",
            "Isolates replaced after they stopped responding or ran out of memory",
        )?;
        let descriptions = [isolates.desc(), in_flight.desc(), replacements.desc()]
            .into_iter()
            .flatten()
            .cloned()
            .collect();
        Ok(Self {
            pools: Mutex::new(Vec::new()),
            isolates,
            in_flight,
            replacements,
            descriptions,
        })
    }
}

impl Collector for Pools {
    fn desc(&self) -> Vec<&Desc> {
        self.descriptions.iter().collect()
    }

    fn collect(&self) -> Vec<MetricFamily> {
        let mut pools = self.pools.lock().unwrap_or_else(PoisonError::into_inner);
        pools.retain(|pool| pool.strong_count() > 0);
        let live: Vec<Arc<RuntimePool>> = pools.iter().filter_map(Weak::upgrade).collect();
        drop(pools);
        let sum =
            |value: fn(&RuntimePool) -> u64| -> u64 { live.iter().map(|pool| value(pool)).sum() };
        self.isolates
            .set(i64::try_from(sum(|pool| pool.size() as u64)).unwrap_or(i64::MAX));
        self.in_flight
            .set(i64::try_from(sum(|pool| pool.in_flight() as u64)).unwrap_or(i64::MAX));
        // A counter that is always the pools' own total; it only grows, as
        // the pools' counts do.
        self.replacements.reset();
        self.replacements.inc_by(sum(RuntimePool::replacements));
        [
            self.isolates.collect(),
            self.in_flight.collect(),
            self.replacements.collect(),
        ]
        .into_iter()
        .flatten()
        .collect()
    }
}

static POOLS: LazyLock<Option<Arc<Pools>>> = LazyLock::new(|| match Pools::new() {
    Ok(pools) => {
        let pools = Arc::new(pools);
        if let Err(error) =
            prometheus::default_registry().register(Box::new(SharedPools(Arc::clone(&pools))))
        {
            tracing::error!(%error, "the isolate pool metrics could not be registered");
        }
        Some(pools)
    }
    Err(error) => {
        tracing::error!(%error, "the isolate pool metrics could not be created");
        None
    }
});

/// The registry owns its collectors; this shares the one `POOLS` holds.
struct SharedPools(Arc<Pools>);

impl Collector for SharedPools {
    fn desc(&self) -> Vec<&Desc> {
        self.0.desc()
    }

    fn collect(&self) -> Vec<MetricFamily> {
        self.0.collect()
    }
}

/// Report on `pool` while it lives.
pub(crate) fn track_pool(pool: &Arc<RuntimePool>) {
    if let Some(pools) = &*POOLS {
        pools
            .pools
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push(Arc::downgrade(pool));
    }
}
