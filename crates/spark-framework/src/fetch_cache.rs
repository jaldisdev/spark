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

//! The data cache behind `fetch`.
//!
//! JavaScript decides whether a fetch may be cached and does the fetching;
//! this keeps the responses and makes sure that, across all isolates, only
//! one caller fetches what is missing or stale while the others wait for it
//! or are served the stale copy.
//!
//! A caller that is to fetch holds a lease on the key. The lease carries the
//! tags and their versions as they were before the fetch began, so the stored
//! response is stale already if they were invalidated meanwhile.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use spark_kv::{Kv, KvError};
use tokio::sync::Notify;

use crate::cache::{Currency, Invalidations, Mark, Stamp};

/// Where cached responses are kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Store {
    /// This instance's memory, shared by its isolates.
    Memory,
    /// The key-value store, shared by every instance.
    Kv,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchCacheSettings {
    /// Without it, every fetch goes to the network, cacheable or not.
    pub enabled: bool,
    /// Where a fetch's response is kept unless it asks otherwise.
    pub store: Store,
    /// The most memory the in-memory store may take for response bodies.
    pub max_memory_bytes: usize,
}

impl Default for FetchCacheSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            store: Store::Memory,
            max_memory_bytes: 64 * 1024 * 1024,
        }
    }
}

/// Responses larger than this are fetched but not kept.
pub const MAX_ENTRY_BYTES: usize = 2 * 1024 * 1024;
/// How long a lease may go unanswered before another caller takes over; the
/// holder may have been terminated.
const LEASE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a stale response stays in the shared store for serving while it
/// is refreshed.
const STALE_KEPT: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, thiserror::Error)]
pub enum FetchCacheError {
    #[error(transparent)]
    Kv(#[from] KvError),
    #[error(
        "the response was to be kept in the shared store, but the server has none; start it with --kv"
    )]
    NoSharedStore,
    #[error(
        "spark.config sets fetchCache.store to \"kv\", but the server has no shared store; start it with --kv or $SPARK_KV_URL"
    )]
    DefaultNeedsSharedStore,
    #[error("a cached response could not be read: {0}")]
    Corrupt(String),
}

/// A response as it is kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    #[serde(skip)]
    pub body: Bytes,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Entry {
    response: CachedResponse,
    /// Milliseconds since the Unix epoch when the fetch began.
    fetched_at: u64,
    /// Seconds the response is fresh for; `None` for as long as it is not
    /// invalidated.
    revalidate: Option<u64>,
    /// Seconds after which the response is not served at all, not even
    /// stale; `None` for as long as it is not invalidated.
    #[serde(default)]
    expire: Option<u64>,
    tags: Vec<String>,
    stamp: Stamp,
}

impl Entry {
    fn stale_at(&self, now: u64) -> bool {
        self.revalidate.is_some_and(|seconds| {
            now >= self.fetched_at.saturating_add(seconds.saturating_mul(1000))
        })
    }

    fn expired_at(&self, now: u64) -> bool {
        self.expire.is_some_and(|seconds| {
            now >= self.fetched_at.saturating_add(seconds.saturating_mul(1000))
        })
    }

    /// The entry as it is written to the shared store: its description as
    /// JSON, a newline, and the body as it is.
    fn encode(&self) -> Result<Bytes, FetchCacheError> {
        let mut encoded = serde_json::to_vec(self)
            .map_err(|error| FetchCacheError::Corrupt(error.to_string()))?;
        encoded.push(b'\n');
        encoded.extend_from_slice(&self.response.body);
        Ok(Bytes::from(encoded))
    }

    fn decode(encoded: &Bytes) -> Result<Self, FetchCacheError> {
        let split = encoded
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or_else(|| FetchCacheError::Corrupt("no header".to_owned()))?;
        let mut entry: Self = serde_json::from_slice(encoded.slice(..split).as_ref())
            .map_err(|error| FetchCacheError::Corrupt(error.to_string()))?;
        entry.response.body = encoded.slice(split + 1..);
        Ok(entry)
    }
}

/// What the cache asks of one caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lookup {
    /// Use this response.
    Fresh(CachedResponse),
    /// Use this response. With `refresh`, the caller holds the lease and
    /// should fetch a new one in the background and [`FetchCache::put`] it.
    Stale {
        response: CachedResponse,
        refresh: bool,
    },
    /// Nothing usable is cached. With `lease`, the caller fetches and stores
    /// the response; without, it fetches for itself only.
    Miss { lease: bool },
}

/// How long a result is kept and what invalidates it, when they are known
/// only once it has been computed, as for `'use cache'` functions.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Settled {
    pub revalidate: Option<u64>,
    pub expire: Option<u64>,
    pub tags: Vec<String>,
}

/// One fetch, as JavaScript describes it.
#[derive(Debug, Clone)]
pub struct Request {
    /// Identifies the response: method, URL and the headers it may vary on.
    pub key: String,
    pub store: Option<Store>,
    pub revalidate: Option<u64>,
    /// The fetch's own tags and those of the page it was made for.
    pub tags: Vec<String>,
}

struct Lease {
    taken: Instant,
    notify: Arc<Notify>,
    revalidate: Option<u64>,
    tags: Vec<String>,
    stamp: Stamp,
    /// When the lease was taken, for tags that are known only at the end.
    mark: Mark,
    fetched_at: u64,
}

pub struct FetchCache {
    settings: FetchCacheSettings,
    kv: Kv,
    invalidations: Arc<Invalidations>,
    memory: Mutex<Memory>,
    leases: Mutex<HashMap<(Store, String), Lease>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // The maps stay consistent even if a holder panicked.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

fn hashed(key: &str) -> String {
    let digest = Sha1::digest(key.as_bytes());
    let mut hex = String::with_capacity(digest.len() * 2);
    for byte in digest {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!("fetch:{hex}")
}

impl FetchCache {
    pub fn new(
        settings: FetchCacheSettings,
        kv: Kv,
        invalidations: Arc<Invalidations>,
    ) -> Result<Self, FetchCacheError> {
        if settings.store == Store::Kv && !kv.is_shared() {
            return Err(FetchCacheError::DefaultNeedsSharedStore);
        }
        Ok(Self {
            memory: Mutex::new(Memory::new(settings.max_memory_bytes)),
            settings,
            kv,
            invalidations,
            leases: Mutex::new(HashMap::new()),
        })
    }

    fn store_for(&self, requested: Option<Store>) -> Result<Store, FetchCacheError> {
        let store = requested.unwrap_or(self.settings.store);
        if store == Store::Kv && !self.kv.is_shared() {
            return Err(FetchCacheError::NoSharedStore);
        }
        Ok(store)
    }

    async fn stamp(&self, store: Store, tags: &[String]) -> Result<Stamp, FetchCacheError> {
        Ok(match store {
            Store::Memory => self.invalidations.stamp(tags),
            Store::Kv => self.invalidations.shared_stamp(tags).await?,
        })
    }

    async fn currency(&self, store: Store, entry: &Entry) -> Result<Currency, FetchCacheError> {
        Ok(match store {
            Store::Memory => self.invalidations.currency(&entry.tags, &entry.stamp),
            Store::Kv => {
                self.invalidations
                    .shared_currency(&entry.tags, &entry.stamp)
                    .await?
            }
        })
    }

    async fn read(&self, store: Store, key: &str) -> Result<Option<Entry>, FetchCacheError> {
        match store {
            Store::Memory => Ok(lock(&self.memory).get(key)),
            Store::Kv => match self.kv.get(&hashed(key)).await? {
                Some(encoded) => match Entry::decode(&encoded) {
                    Ok(entry) => Ok(Some(entry)),
                    Err(error) => {
                        tracing::warn!(%error, "ignoring a cached response that cannot be read");
                        Ok(None)
                    }
                },
                None => Ok(None),
            },
        }
    }

    /// What to do about one fetch. Waits while another caller fetches the
    /// same response for the cache.
    pub async fn lookup(&self, request: &Request) -> Result<Lookup, FetchCacheError> {
        if !self.settings.enabled {
            return Ok(Lookup::Miss { lease: false });
        }
        let store = self.store_for(request.store)?;
        let slot = (store, request.key.clone());
        loop {
            let entry = self.read(store, &request.key).await?;
            let usable = match entry {
                Some(entry) if !entry.expired_at(now_millis()) => {
                    match self.currency(store, &entry).await? {
                        Currency::Current => Some((entry, false)),
                        Currency::Stale => Some((entry, true)),
                        Currency::Invalidated => None,
                    }
                }
                _ => None,
            };
            let stamp = self.stamp(store, &request.tags).await?;

            let waiting = {
                let mut leases = lock(&self.leases);
                if let Some(lease) = leases.get(&slot)
                    && lease.taken.elapsed() >= LEASE_TIMEOUT
                {
                    tracing::warn!("a cached fetch was never answered; another caller takes over");
                    lease.notify.notify_waiters();
                    leases.remove(&slot);
                }
                let held = leases.get(&slot).map(|lease| Arc::clone(&lease.notify));
                match (usable, held) {
                    (Some((entry, false)), _) if !entry.stale_at(now_millis()) => {
                        return Ok(Lookup::Fresh(entry.response));
                    }
                    (Some((entry, _)), Some(_)) => {
                        return Ok(Lookup::Stale {
                            response: entry.response,
                            refresh: false,
                        });
                    }
                    (Some((entry, _)), None) => {
                        leases.insert(slot.clone(), self.lease(request, stamp));
                        return Ok(Lookup::Stale {
                            response: entry.response,
                            refresh: true,
                        });
                    }
                    (None, None) => {
                        leases.insert(slot.clone(), self.lease(request, stamp));
                        return Ok(Lookup::Miss { lease: true });
                    }
                    // Created under the lock the holder answers under, so the
                    // answer cannot slip in before this caller listens.
                    (None, Some(notify)) => notify.notified_owned(),
                }
            };
            if tokio::time::timeout(LEASE_TIMEOUT, waiting).await.is_err() {
                return Ok(Lookup::Miss { lease: false });
            }
        }
    }

    fn lease(&self, request: &Request, stamp: Stamp) -> Lease {
        Lease {
            taken: Instant::now(),
            notify: Arc::new(Notify::new()),
            revalidate: request.revalidate,
            tags: request.tags.clone(),
            stamp,
            mark: self.invalidations.mark(),
            fetched_at: now_millis(),
        }
    }

    /// Keep the response the lease holder fetched, and wake those waiting.
    /// `settled` gives the lifetime and further tags when they were not
    /// known at the lookup.
    pub async fn put(
        &self,
        key: &str,
        store: Option<Store>,
        response: CachedResponse,
        settled: Option<Settled>,
    ) -> Result<(), FetchCacheError> {
        let store = self.store_for(store)?;
        let Some(lease) = lock(&self.leases).remove(&(store, key.to_owned())) else {
            tracing::debug!("a cached fetch was answered after its lease had passed on");
            return Ok(());
        };
        let entry = match settled {
            None => Some(Entry {
                response,
                fetched_at: lease.fetched_at,
                revalidate: lease.revalidate,
                expire: None,
                tags: lease.tags,
                stamp: lease.stamp,
            }),
            Some(settled) => {
                let mut tags = lease.tags;
                for tag in settled.tags {
                    if !tags.contains(&tag) {
                        tags.push(tag);
                    }
                }
                // The tags were not known when the work began, so their
                // versions then are not either: what was invalidated while
                // it ran is not kept.
                if self.invalidations.invalidated_since(lease.mark, &tags) {
                    tracing::debug!("a cached result was invalidated while it was computed");
                    None
                } else {
                    match self.stamp(store, &tags).await {
                        Ok(stamp) => Some(Entry {
                            response,
                            fetched_at: lease.fetched_at,
                            revalidate: settled.revalidate,
                            expire: settled.expire,
                            tags,
                            stamp,
                        }),
                        Err(error) => {
                            lease.notify.notify_waiters();
                            return Err(error);
                        }
                    }
                }
            }
        };
        let result = match entry {
            None => Ok(()),
            Some(entry) if entry.response.body.len() > MAX_ENTRY_BYTES => {
                tracing::debug!(
                    bytes = entry.response.body.len(),
                    "a response is too large to cache"
                );
                Ok(())
            }
            Some(entry) => match store {
                Store::Memory => {
                    lock(&self.memory).insert(key.to_owned(), entry);
                    Ok(())
                }
                Store::Kv => {
                    let ttl = match (entry.expire, entry.revalidate) {
                        (Some(expire), _) => Some(Duration::from_secs(expire)),
                        (None, revalidate) => revalidate
                            .map(|seconds| Duration::from_secs(seconds).saturating_add(STALE_KEPT)),
                    };
                    match entry.encode() {
                        Ok(encoded) => self
                            .kv
                            .set(&hashed(key), encoded, ttl)
                            .await
                            .map_err(FetchCacheError::from),
                        Err(error) => Err(error),
                    }
                }
            },
        };
        lease.notify.notify_waiters();
        result
    }

    /// Give up a lease without storing anything, waking those waiting so they
    /// fetch for themselves.
    pub fn release(&self, key: &str, store: Option<Store>) -> Result<(), FetchCacheError> {
        let store = self.store_for(store)?;
        if let Some(lease) = lock(&self.leases).remove(&(store, key.to_owned())) {
            lease.notify.notify_waiters();
        }
        Ok(())
    }
}

/// Entries kept in memory, the least recently used dropped first once the
/// bodies exceed the budget.
struct Memory {
    budget: usize,
    used: usize,
    tick: u64,
    entries: HashMap<String, (Entry, u64)>,
    order: BTreeMap<u64, String>,
}

impl Memory {
    fn new(budget: usize) -> Self {
        Self {
            budget,
            used: 0,
            tick: 0,
            entries: HashMap::new(),
            order: BTreeMap::new(),
        }
    }

    fn touch(&mut self) -> u64 {
        self.tick += 1;
        self.tick
    }

    fn get(&mut self, key: &str) -> Option<Entry> {
        let tick = self.touch();
        let (entry, used) = self.entries.get_mut(key)?;
        self.order.remove(used);
        *used = tick;
        self.order.insert(tick, key.to_owned());
        Some(entry.clone())
    }

    fn insert(&mut self, key: String, entry: Entry) {
        self.remove(&key);
        let size = entry.response.body.len();
        if size > self.budget {
            return;
        }
        while self.used + size > self.budget {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            if let Some((evicted, _)) = self.entries.remove(&oldest) {
                self.used -= evicted.response.body.len();
            }
        }
        let tick = self.touch();
        self.used += size;
        self.order.insert(tick, key.clone());
        self.entries.insert(key, (entry, tick));
        crate::metrics::fetch_cache_memory(self.used);
    }

    fn remove(&mut self, key: &str) {
        if let Some((entry, used)) = self.entries.remove(key) {
            self.order.remove(&used);
            self.used -= entry.response.body.len();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn response(body: &'static str) -> CachedResponse {
        CachedResponse {
            status: 200,
            headers: vec![("content-type".to_owned(), "text/plain".to_owned())],
            body: Bytes::from_static(body.as_bytes()),
        }
    }

    async fn cache() -> (Arc<FetchCache>, Arc<Invalidations>) {
        let kv = Kv::memory();
        let invalidations = Invalidations::start(kv.clone()).await.expect("started");
        let cache = FetchCache::new(
            FetchCacheSettings::default(),
            kv,
            Arc::clone(&invalidations),
        )
        .expect("created");
        (Arc::new(cache), invalidations)
    }

    fn request(revalidate: Option<u64>, tags: &[&str]) -> Request {
        Request {
            key: "GET https://example.com/".to_owned(),
            store: None,
            revalidate,
            tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
        }
    }

    #[tokio::test]
    async fn a_miss_is_fetched_once_and_then_served() {
        let (cache, _) = cache().await;
        let request = request(None, &["catalog"]);
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
        cache
            .put(&request.key, None, response("first"), None)
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Fresh(response("first"))
        );
    }

    #[tokio::test]
    async fn concurrent_callers_wait_for_the_one_fetching() {
        let (cache, _) = cache().await;
        let request = request(None, &[]);
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
        let waiting = tokio::spawn({
            let cache = Arc::clone(&cache);
            let request = request.clone();
            async move { cache.lookup(&request).await.expect("looked up") }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!waiting.is_finished());
        cache
            .put(&request.key, None, response("shared"), None)
            .await
            .expect("stored");
        assert_eq!(
            waiting.await.expect("joined"),
            Lookup::Fresh(response("shared"))
        );
    }

    #[tokio::test]
    async fn a_released_lease_passes_to_a_waiting_caller() {
        let (cache, _) = cache().await;
        let request = request(None, &[]);
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
        let waiting = tokio::spawn({
            let cache = Arc::clone(&cache);
            let request = request.clone();
            async move { cache.lookup(&request).await.expect("looked up") }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        cache.release(&request.key, None).expect("released");
        assert_eq!(waiting.await.expect("joined"), Lookup::Miss { lease: true });
    }

    #[tokio::test]
    async fn an_invalidated_tag_makes_the_entry_a_miss() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &["catalog", "path:/shop"]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(&request.key, None, response("old"), None)
            .await
            .expect("stored");
        invalidations
            .invalidate(&["path:/shop".to_owned()])
            .await
            .expect("invalidated");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn data_fetched_across_an_invalidation_is_stored_stale() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &["catalog"]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        invalidations
            .invalidate(&["catalog".to_owned()])
            .await
            .expect("invalidated");
        cache
            .put(&request.key, None, response("fetched before"), None)
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn an_expired_entry_is_served_stale_while_one_caller_refreshes() {
        let (cache, _) = cache().await;
        let request = request(Some(0), &[]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(&request.key, None, response("old"), None)
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Stale {
                response: response("old"),
                refresh: true
            }
        );
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Stale {
                response: response("old"),
                refresh: false
            }
        );
    }

    fn settled(revalidate: Option<u64>, expire: Option<u64>, tags: &[&str]) -> Option<Settled> {
        Some(Settled {
            revalidate,
            expire,
            tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
        })
    }

    #[tokio::test]
    async fn a_result_takes_the_lifetime_and_tags_it_settled_on() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &["path:/shop"]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(
                &request.key,
                None,
                response("computed"),
                settled(Some(0), None, &["catalog"]),
            )
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Stale {
                response: response("computed"),
                refresh: true
            }
        );
        cache.release(&request.key, None).expect("released");
        invalidations
            .invalidate(&["catalog".to_owned()])
            .await
            .expect("invalidated");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn an_expired_result_is_not_served_even_stale() {
        let (cache, _) = cache().await;
        let request = request(None, &[]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(
                &request.key,
                None,
                response("short"),
                settled(Some(0), Some(0), &[]),
            )
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn a_result_whose_tags_were_invalidated_while_it_ran_is_not_kept() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &[]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        invalidations
            .invalidate(&["catalog".to_owned()])
            .await
            .expect("invalidated");
        cache
            .put(
                &request.key,
                None,
                response("computed before"),
                settled(None, None, &["catalog"]),
            )
            .await
            .expect("answered");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn a_softly_invalidated_entry_is_served_stale_while_one_caller_refreshes() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &["catalog"]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(&request.key, None, response("old"), None)
            .await
            .expect("stored");
        invalidations
            .invalidate_stale(&["catalog".to_owned()], Duration::from_secs(3600))
            .await
            .expect("invalidated");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Stale {
                response: response("old"),
                refresh: true
            }
        );
        cache
            .put(&request.key, None, response("new"), None)
            .await
            .expect("stored");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Fresh(response("new"))
        );
    }

    #[tokio::test]
    async fn a_softly_invalidated_entry_past_its_deadline_is_a_miss() {
        let (cache, invalidations) = cache().await;
        let request = request(None, &["catalog"]);
        assert!(matches!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        ));
        cache
            .put(&request.key, None, response("old"), None)
            .await
            .expect("stored");
        invalidations
            .invalidate_stale(&["catalog".to_owned()], Duration::ZERO)
            .await
            .expect("invalidated");
        assert_eq!(
            cache.lookup(&request).await.expect("looked up"),
            Lookup::Miss { lease: true }
        );
    }

    #[tokio::test]
    async fn the_shared_store_must_exist_to_be_used() {
        let (cache, _) = cache().await;
        let mut request = request(None, &[]);
        request.store = Some(Store::Kv);
        assert!(matches!(
            cache.lookup(&request).await,
            Err(FetchCacheError::NoSharedStore)
        ));
    }

    #[test]
    fn memory_drops_the_least_recently_used_first() {
        let entry = |body: &'static str| Entry {
            response: response(body),
            fetched_at: 0,
            revalidate: None,
            expire: None,
            tags: Vec::new(),
            stamp: Stamp::default(),
        };
        let mut memory = Memory::new(10);
        memory.insert("a".to_owned(), entry("aaaa"));
        memory.insert("b".to_owned(), entry("bbbb"));
        assert!(memory.get("a").is_some());
        memory.insert("c".to_owned(), entry("cccc"));
        assert!(memory.get("b").is_none());
        assert!(memory.get("a").is_some());
        assert!(memory.get("c").is_some());
        assert_eq!(memory.used, 8);
    }
}
