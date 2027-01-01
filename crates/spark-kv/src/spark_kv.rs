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

//! Key-value storage for Spark applications.
//!
//! With a Redis URL, every instance of the application shares one store and
//! messages published by one reach the others. Without one, the store lives
//! in this process's memory, which is enough for one instance and for
//! development.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;
use futures_util::StreamExt;
use redis::AsyncCommands;
use redis::aio::ConnectionManager;
use tokio::sync::{broadcast, mpsc};

mod plugin;

pub use plugin::plugin;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum KvError {
    #[error("could not reach the key-value store: {0}")]
    Connection(String),
    #[error("the key-value store rejected the operation: {0}")]
    Command(String),
}

fn command(error: redis::RedisError) -> KvError {
    if error.is_connection_dropped() || error.is_io_error() {
        KvError::Connection(error.to_string())
    } else {
        KvError::Command(error.to_string())
    }
}

/// The prefix every key and channel gets unless another is chosen, so an
/// application can share a Redis server with other software.
pub const DEFAULT_PREFIX: &str = "spark:";

/// How long a subscription waits before it reconnects to Redis.
const RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// How many messages may wait for a slow subscriber.
const SUBSCRIPTION_DEPTH: usize = 256;
/// The in-memory store sweeps expired entries after this many writes.
const SWEEP_EVERY: usize = 1024;

/// A handle on the store. Cloning is cheap and shares the connection.
#[derive(Clone)]
pub struct Kv {
    backend: Arc<Backend>,
    prefix: Arc<str>,
}

impl std::fmt::Debug for Kv {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let kind = match *self.backend {
            Backend::Redis { .. } => "redis",
            Backend::Memory(_) => "memory",
        };
        formatter
            .debug_struct("Kv")
            .field("backend", &kind)
            .field("prefix", &self.prefix)
            .finish()
    }
}

enum Backend {
    Redis {
        client: redis::Client,
        connection: ConnectionManager,
    },
    Memory(Memory),
}

/// What a subscription delivers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Delivery {
    Message(Bytes),
    /// The subscription was cut off and has been restored. Messages published
    /// in between were missed; a subscriber that keeps derived state should
    /// treat it as possibly stale.
    Reconnected,
}

/// A subscription to one channel. Dropping it unsubscribes.
pub struct Subscription {
    receiver: mpsc::Receiver<Delivery>,
}

impl Subscription {
    /// The next delivery, or `None` once the store has gone away.
    pub async fn next(&mut self) -> Option<Delivery> {
        self.receiver.recv().await
    }
}

impl Kv {
    /// A store in this process's memory.
    pub fn memory() -> Self {
        Self {
            backend: Arc::new(Backend::Memory(Memory::default())),
            prefix: Arc::from(DEFAULT_PREFIX),
        }
    }

    /// Connect to Redis. The connection is established before this returns,
    /// so a wrong address fails at startup rather than at the first request;
    /// later it reconnects on its own.
    pub async fn connect(url: &str) -> Result<Self, KvError> {
        let client = redis::Client::open(url).map_err(|error| {
            KvError::Connection(format!("{url:?} is not a usable address: {error}"))
        })?;
        let connection = ConnectionManager::new(client.clone())
            .await
            .map_err(|error| KvError::Connection(error.to_string()))?;
        Ok(Self {
            backend: Arc::new(Backend::Redis { client, connection }),
            prefix: Arc::from(DEFAULT_PREFIX),
        })
    }

    /// Put `prefix` before every key and channel instead of [`DEFAULT_PREFIX`].
    #[must_use]
    pub fn with_prefix(mut self, prefix: &str) -> Self {
        self.prefix = Arc::from(prefix);
        self
    }

    /// Whether other instances see the same data and messages.
    pub fn is_shared(&self) -> bool {
        matches!(*self.backend, Backend::Redis { .. })
    }

    fn key(&self, key: &str) -> String {
        format!("{}{key}", self.prefix)
    }

    pub async fn get(&self, key: &str) -> Result<Option<Bytes>, KvError> {
        match &*self.backend {
            Backend::Redis { connection, .. } => {
                let value: Option<Vec<u8>> = connection
                    .clone()
                    .get(self.key(key))
                    .await
                    .map_err(command)?;
                Ok(value.map(Bytes::from))
            }
            Backend::Memory(memory) => Ok(memory.get(&self.key(key))),
        }
    }

    /// Several values in one round trip, in the order of `keys`.
    pub async fn get_many(&self, keys: &[&str]) -> Result<Vec<Option<Bytes>>, KvError> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        match &*self.backend {
            Backend::Redis { connection, .. } => {
                let prefixed: Vec<String> = keys.iter().map(|key| self.key(key)).collect();
                let values: Vec<Option<Vec<u8>>> = redis::cmd("MGET")
                    .arg(&prefixed)
                    .query_async(&mut connection.clone())
                    .await
                    .map_err(command)?;
                Ok(values
                    .into_iter()
                    .map(|value| value.map(Bytes::from))
                    .collect())
            }
            Backend::Memory(memory) => {
                Ok(keys.iter().map(|key| memory.get(&self.key(key))).collect())
            }
        }
    }

    /// Store `value`, replacing what was there. With `ttl`, it expires after
    /// that long.
    pub async fn set(&self, key: &str, value: Bytes, ttl: Option<Duration>) -> Result<(), KvError> {
        match &*self.backend {
            Backend::Redis { connection, .. } => {
                let mut connection = connection.clone();
                match ttl {
                    // Redis refuses an expiry of zero; a value that expires at
                    // once is the same as no value.
                    Some(ttl) if ttl.is_zero() => {
                        let _deleted: u64 = connection.del(self.key(key)).await.map_err(command)?;
                    }
                    Some(ttl) => {
                        let milliseconds =
                            u64::try_from(ttl.as_millis()).unwrap_or(u64::MAX).max(1);
                        let () = redis::cmd("SET")
                            .arg(self.key(key))
                            .arg(value.as_ref())
                            .arg("PX")
                            .arg(milliseconds)
                            .query_async(&mut connection)
                            .await
                            .map_err(command)?;
                    }
                    None => {
                        let () = connection
                            .set(self.key(key), value.as_ref())
                            .await
                            .map_err(command)?;
                    }
                }
                Ok(())
            }
            Backend::Memory(memory) => {
                memory.set(self.key(key), value, ttl);
                Ok(())
            }
        }
    }

    /// Add one to the counter at `key` (missing counts as zero) and return
    /// the new value. Atomic across instances when the store is shared.
    pub async fn increment(&self, key: &str) -> Result<u64, KvError> {
        match &*self.backend {
            Backend::Redis { connection, .. } => connection
                .clone()
                .incr(self.key(key), 1_u64)
                .await
                .map_err(command),
            Backend::Memory(memory) => Ok(memory.increment(self.key(key))),
        }
    }

    /// Remove `key`, reporting whether it was there.
    pub async fn delete(&self, key: &str) -> Result<bool, KvError> {
        match &*self.backend {
            Backend::Redis { connection, .. } => {
                let removed: u64 = connection
                    .clone()
                    .del(self.key(key))
                    .await
                    .map_err(command)?;
                Ok(removed > 0)
            }
            Backend::Memory(memory) => Ok(memory.delete(&self.key(key))),
        }
    }

    /// Send `payload` to every current subscriber of `channel`, in all
    /// instances when the store is shared.
    pub async fn publish(&self, channel: &str, payload: Bytes) -> Result<(), KvError> {
        match &*self.backend {
            Backend::Redis { connection, .. } => {
                let _reached: u64 = connection
                    .clone()
                    .publish(self.key(channel), payload.as_ref())
                    .await
                    .map_err(command)?;
                Ok(())
            }
            Backend::Memory(memory) => {
                memory.publish(&self.key(channel), payload);
                Ok(())
            }
        }
    }

    /// Listen to `channel`. A Redis subscription reconnects by itself and
    /// reports [`Delivery::Reconnected`] when it does.
    pub async fn subscribe(&self, channel: &str) -> Result<Subscription, KvError> {
        let (sender, receiver) = mpsc::channel(SUBSCRIPTION_DEPTH);
        let channel = self.key(channel);
        match &*self.backend {
            Backend::Redis { client, .. } => {
                let pubsub = open_pubsub(client, &channel).await?;
                tokio::spawn(forward_redis(client.clone(), channel, pubsub, sender));
            }
            Backend::Memory(memory) => {
                tokio::spawn(forward_memory(memory.subscribe(&channel), sender));
            }
        }
        Ok(Subscription { receiver })
    }
}

async fn open_pubsub(client: &redis::Client, channel: &str) -> Result<redis::aio::PubSub, KvError> {
    let mut pubsub = client
        .get_async_pubsub()
        .await
        .map_err(|error| KvError::Connection(error.to_string()))?;
    pubsub.subscribe(channel).await.map_err(command)?;
    Ok(pubsub)
}

async fn forward_redis(
    client: redis::Client,
    channel: String,
    mut pubsub: redis::aio::PubSub,
    sender: mpsc::Sender<Delivery>,
) {
    loop {
        {
            let mut messages = pubsub.on_message();
            loop {
                tokio::select! {
                    () = sender.closed() => return,
                    message = messages.next() => {
                        let Some(message) = message else { break };
                        let payload = match message.get_payload::<Vec<u8>>() {
                            Ok(payload) => payload,
                            Err(error) => {
                                tracing::warn!(%error, channel, "dropping a message whose payload could not be read");
                                continue;
                            }
                        };
                        if sender.send(Delivery::Message(Bytes::from(payload))).await.is_err() {
                            return;
                        }
                    }
                }
            }
        }
        tracing::warn!(
            channel,
            "the subscription to the key-value store was lost; reconnecting"
        );
        pubsub = loop {
            tokio::select! {
                () = sender.closed() => return,
                () = tokio::time::sleep(RECONNECT_DELAY) => {}
            }
            match open_pubsub(&client, &channel).await {
                Ok(pubsub) => break pubsub,
                Err(error) => {
                    tracing::warn!(%error, channel, "reconnecting the subscription failed")
                }
            }
        };
        if sender.send(Delivery::Reconnected).await.is_err() {
            return;
        }
    }
}

async fn forward_memory(mut receiver: broadcast::Receiver<Bytes>, sender: mpsc::Sender<Delivery>) {
    loop {
        let delivery = tokio::select! {
            () = sender.closed() => return,
            received = receiver.recv() => match received {
                Ok(payload) => Delivery::Message(payload),
                // The subscriber fell behind and messages were dropped, which
                // it has to hear about the same way as a lost connection.
                Err(broadcast::error::RecvError::Lagged(_)) => Delivery::Reconnected,
                Err(broadcast::error::RecvError::Closed) => return,
            },
        };
        if sender.send(delivery).await.is_err() {
            return;
        }
    }
}

#[derive(Default)]
struct Memory {
    entries: Mutex<Entries>,
    channels: Mutex<HashMap<String, broadcast::Sender<Bytes>>>,
}

#[derive(Default)]
struct Entries {
    values: HashMap<String, (Bytes, Option<Instant>)>,
    writes: usize,
}

/// A poisoned lock only means another thread panicked while holding it; the
/// map itself is still consistent, so the store keeps working.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Memory {
    fn get(&self, key: &str) -> Option<Bytes> {
        let mut entries = lock(&self.entries);
        match entries.values.get(key) {
            Some((_, Some(expires))) if *expires <= Instant::now() => {
                entries.values.remove(key);
                None
            }
            Some((value, _)) => Some(value.clone()),
            None => None,
        }
    }

    fn set(&self, key: String, value: Bytes, ttl: Option<Duration>) {
        let now = Instant::now();
        let mut entries = lock(&self.entries);
        entries.writes += 1;
        if entries.writes.is_multiple_of(SWEEP_EVERY) {
            entries
                .values
                .retain(|_, (_, expires)| expires.is_none_or(|expires| expires > now));
        }
        match ttl {
            Some(ttl) if ttl.is_zero() => {
                entries.values.remove(&key);
            }
            _ => {
                let expires = ttl.and_then(|ttl| now.checked_add(ttl));
                entries.values.insert(key, (value, expires));
            }
        }
    }

    fn increment(&self, key: String) -> u64 {
        let now = Instant::now();
        let mut entries = lock(&self.entries);
        let current = match entries.values.get(&key) {
            Some((value, expires)) if expires.is_none_or(|expires| expires > now) => {
                std::str::from_utf8(value)
                    .ok()
                    .and_then(|text| text.parse::<u64>().ok())
                    .unwrap_or(0)
            }
            _ => 0,
        };
        let next = current.saturating_add(1);
        let expires = entries.values.get(&key).and_then(|(_, expires)| *expires);
        entries
            .values
            .insert(key, (Bytes::from(next.to_string()), expires));
        next
    }

    fn delete(&self, key: &str) -> bool {
        let mut entries = lock(&self.entries);
        match entries.values.remove(key) {
            Some((_, Some(expires))) => expires > Instant::now(),
            Some((_, None)) => true,
            None => false,
        }
    }

    fn publish(&self, channel: &str, payload: Bytes) {
        if let Some(sender) = lock(&self.channels).get(channel)
            && sender.send(payload).is_err()
        {
            tracing::trace!(channel, "published with nobody subscribed");
        }
    }

    fn subscribe(&self, channel: &str) -> broadcast::Receiver<Bytes> {
        lock(&self.channels)
            .entry(channel.to_owned())
            .or_insert_with(|| broadcast::channel(SUBSCRIPTION_DEPTH).0)
            .subscribe()
    }
}
