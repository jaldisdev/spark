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

//! Invalidating cached data by tag and by path.
//!
//! Every tag has a version that invalidating it increases. Cached data
//! records the versions of its tags as they were when it was fetched, and is
//! current only while they are unchanged. Versions rather than times keep
//! clocks out of it, and taking them before the fetch means data fetched
//! across an invalidation is already stale when it is stored.
//!
//! Each instance counts versions for its own memory. With a shared store, the
//! store keeps versions for shared data, and every instance hears about
//! invalidations by message and counts them locally too.
//!
//! A tag may also be invalidated softly (`revalidateTag(tag, profile)`): its
//! data is served stale while it is fetched again, until a deadline. Every
//! tag has a second version for that, which both kinds increase; the
//! deadline is a time, so instances sharing a store need clocks that agree.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, PoisonError, RwLock};
use std::time::Duration;

use bytes::Bytes;
use spark_kv::{Delivery, Kv, KvError};

const CHANNEL: &str = "invalidations";
const VERSION_PREFIX: &str = "tag:";
const SOFT_PREFIX: &str = "soft:";
const DEADLINE_PREFIX: &str = "deadline:";
/// How many invalidations are remembered by tag, for telling whether data
/// computed meanwhile is current. Beyond it, everything computed across
/// them counts as invalidated.
const REMEMBERED: usize = 4096;

/// The tags a render of `path` implicitly carries: the page itself, and every
/// layout level above it.
pub fn path_tags(path: &str) -> Vec<String> {
    let path = normalize(path);
    let mut tags = vec![format!("path:{path}"), "layout:/".to_owned()];
    let mut prefix = String::new();
    for segment in path.split('/').filter(|segment| !segment.is_empty()) {
        prefix.push('/');
        prefix.push_str(segment);
        tags.push(format!("layout:{prefix}"));
    }
    tags
}

/// The tag `revalidatePath` invalidates: the page at `path`, or with
/// `layout` everything at and below it.
pub fn revalidated_path_tag(path: &str, layout: bool) -> String {
    let path = normalize(path);
    if layout {
        format!("layout:{path}")
    } else {
        format!("path:{path}")
    }
}

fn normalize(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    }
}

/// Invalidate `tags` for every instance sharing `kv`: their shared versions
/// go up, and the instances hear of it and count it for their own memory.
/// Also what `spark revalidate` does from outside any server.
pub async fn announce(kv: &Kv, tags: &[String]) -> Result<(), KvError> {
    for tag in tags {
        kv.increment(&format!("{VERSION_PREFIX}{tag}")).await?;
        kv.increment(&format!("{SOFT_PREFIX}{tag}")).await?;
    }
    let payload = serde_json::to_vec(tags)
        .map_err(|error| KvError::Command(format!("encoding the tags failed: {error}")))?;
    kv.publish(CHANNEL, Bytes::from(payload)).await
}

/// A soft invalidation as instances tell each other of it.
#[derive(serde::Serialize, serde::Deserialize)]
struct StaleMessage {
    tags: Vec<String>,
    /// Milliseconds since the Unix epoch until which stale data may be served.
    until: u64,
}

/// Invalidate `tags` softly for every instance sharing `kv`: their data is
/// served stale while it is fetched again, until `until` (milliseconds since
/// the Unix epoch).
pub async fn announce_stale(kv: &Kv, tags: &[String], until: u64) -> Result<(), KvError> {
    for tag in tags {
        kv.increment(&format!("{SOFT_PREFIX}{tag}")).await?;
        kv.set(
            &format!("{DEADLINE_PREFIX}{tag}"),
            Bytes::from(until.to_string()),
            None,
        )
        .await?;
    }
    let payload = serde_json::to_vec(&StaleMessage {
        tags: tags.to_vec(),
        until,
    })
    .map_err(|error| KvError::Command(format!("encoding the tags failed: {error}")))?;
    kv.publish(CHANNEL, Bytes::from(payload)).await
}

/// Whether cached data is still what its tags say it should be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Currency {
    Current,
    /// A tag was invalidated softly: serve it while fetching it again.
    Stale,
    Invalidated,
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| {
            u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
        })
}

/// A moment in the sequence of invalidations, for data whose tags are known
/// only once it has been computed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mark {
    epoch: u64,
    sequence: u64,
}

/// The versions of some tags at one moment, kept with cached data.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Stamp {
    /// Increased whenever invalidations may have been missed, which makes
    /// everything stamped before stale.
    epoch: u64,
    versions: Vec<u64>,
    /// The versions both kinds of invalidation increase; empty in data
    /// stored before there were soft invalidations.
    #[serde(default)]
    soft: Vec<u64>,
}

impl Stamp {
    /// How `stored`, the stamp kept with data, compares with this one, the
    /// current stamp of the same tags; `deadlines` are the tags' current
    /// soft deadlines.
    fn currency_of(&self, stored: &Self, deadlines: &[u64], now: u64) -> Currency {
        if self.epoch != stored.epoch || self.versions != stored.versions {
            return Currency::Invalidated;
        }
        if stored.soft.len() != self.soft.len() || stored.soft == self.soft {
            return Currency::Current;
        }
        let until = self
            .soft
            .iter()
            .zip(&stored.soft)
            .zip(deadlines)
            .filter(|((current, kept), _)| current != kept)
            .map(|(_, deadline)| *deadline)
            .min()
            .unwrap_or(0);
        if now < until {
            Currency::Stale
        } else {
            Currency::Invalidated
        }
    }
}

#[derive(Default)]
struct Local {
    epoch: u64,
    versions: HashMap<String, u64>,
    soft: HashMap<String, u64>,
    /// Until when data of a softly invalidated tag may be served stale.
    deadlines: HashMap<String, u64>,
    /// Counts every tag invalidated here.
    sequence: u64,
    /// The latest invalidations, oldest first, with their place in the sequence.
    recent: VecDeque<(u64, String)>,
}

pub struct Invalidations {
    kv: Kv,
    local: RwLock<Local>,
}

impl Invalidations {
    /// Start listening for invalidations other instances announce.
    pub async fn start(kv: Kv) -> Result<Arc<Self>, KvError> {
        let invalidations = Arc::new(Self {
            kv: kv.clone(),
            local: RwLock::new(Local::default()),
        });
        if kv.is_shared() {
            let mut subscription = kv.subscribe(CHANNEL).await?;
            let listener = Arc::downgrade(&invalidations);
            tokio::spawn(async move {
                while let Some(delivery) = subscription.next().await {
                    let Some(invalidations) = listener.upgrade() else {
                        return;
                    };
                    match delivery {
                        Delivery::Message(payload) => {
                            if let Ok(tags) = serde_json::from_slice::<Vec<String>>(&payload) {
                                invalidations.bump(&tags);
                            } else {
                                match serde_json::from_slice::<StaleMessage>(&payload) {
                                    Ok(message) => {
                                        invalidations.bump_stale(&message.tags, message.until);
                                    }
                                    Err(error) => {
                                        tracing::warn!(%error, "ignoring an invalidation message Spark cannot read");
                                    }
                                }
                            }
                        }
                        Delivery::Reconnected => {
                            tracing::warn!(
                                "invalidations may have been missed while the store was unreachable; treating all cached data as stale"
                            );
                            invalidations.write().epoch += 1;
                        }
                    }
                }
            });
        }
        Ok(invalidations)
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, Local> {
        // The maps stay consistent even if a holder panicked.
        self.local.write().unwrap_or_else(PoisonError::into_inner)
    }

    fn bump(&self, tags: &[String]) {
        let mut local = self.write();
        for tag in tags {
            *local.versions.entry(tag.clone()).or_insert(0) += 1;
            *local.soft.entry(tag.clone()).or_insert(0) += 1;
            local.sequence += 1;
            let sequence = local.sequence;
            local.recent.push_back((sequence, tag.clone()));
            if local.recent.len() > REMEMBERED {
                local.recent.pop_front();
            }
        }
    }

    fn bump_stale(&self, tags: &[String], until: u64) {
        let mut local = self.write();
        for tag in tags {
            *local.soft.entry(tag.clone()).or_insert(0) += 1;
            local.deadlines.insert(tag.clone(), until);
            local.sequence += 1;
            let sequence = local.sequence;
            local.recent.push_back((sequence, tag.clone()));
            if local.recent.len() > REMEMBERED {
                local.recent.pop_front();
            }
        }
    }

    /// Invalidate `tags` softly, here and with a shared store everywhere:
    /// their data is served stale while it is fetched again, for at most
    /// `expire` more.
    pub async fn invalidate_stale(&self, tags: &[String], expire: Duration) -> Result<(), KvError> {
        if tags.is_empty() {
            return Ok(());
        }
        let until =
            now_millis().saturating_add(u64::try_from(expire.as_millis()).unwrap_or(u64::MAX));
        self.bump_stale(tags, until);
        if !self.kv.is_shared() {
            return Ok(());
        }
        announce_stale(&self.kv, tags, until).await
    }

    /// How data kept in this instance with `stored` for `tags` compares with
    /// the tags' current versions.
    pub fn currency(&self, tags: &[String], stored: &Stamp) -> Currency {
        let deadlines: Vec<u64> = {
            let local = self.local.read().unwrap_or_else(PoisonError::into_inner);
            tags.iter()
                .map(|tag| local.deadlines.get(tag).copied().unwrap_or(0))
                .collect()
        };
        self.stamp(tags)
            .currency_of(stored, &deadlines, now_millis())
    }

    /// The same for data kept in the shared store.
    pub async fn shared_currency(
        &self,
        tags: &[String],
        stored: &Stamp,
    ) -> Result<Currency, KvError> {
        let current = self.shared_stamp(tags).await?;
        let deadlines = self.shared_numbers(DEADLINE_PREFIX, tags).await?;
        Ok(current.currency_of(stored, &deadlines, now_millis()))
    }

    /// The present moment, to ask later what was invalidated since.
    pub fn mark(&self) -> Mark {
        let local = self.local.read().unwrap_or_else(PoisonError::into_inner);
        Mark {
            epoch: local.epoch,
            sequence: local.sequence,
        }
    }

    /// Whether any of `tags` may have been invalidated since `mark`: one of
    /// them was, or what happened is no longer known.
    pub fn invalidated_since(&self, mark: Mark, tags: &[String]) -> bool {
        let local = self.local.read().unwrap_or_else(PoisonError::into_inner);
        if local.epoch != mark.epoch {
            return true;
        }
        if local.sequence == mark.sequence {
            return false;
        }
        let forgotten = local
            .recent
            .front()
            .is_none_or(|(oldest, _)| *oldest > mark.sequence + 1);
        forgotten
            || local
                .recent
                .iter()
                .any(|(sequence, tag)| *sequence > mark.sequence && tags.contains(tag))
    }

    /// Invalidate `tags` here and, with a shared store, everywhere.
    pub async fn invalidate(&self, tags: &[String]) -> Result<(), KvError> {
        if tags.is_empty() {
            return Ok(());
        }
        // Locally at once, so what this request renders next is already
        // fresh; the instance's own message bumps the versions once more on
        // its way back, which costs nothing but a refetch.
        self.bump(tags);
        if !self.kv.is_shared() {
            return Ok(());
        }
        announce(&self.kv, tags).await
    }

    /// The local versions of `tags`, for data kept in this instance.
    pub fn stamp(&self, tags: &[String]) -> Stamp {
        let local = self.local.read().unwrap_or_else(PoisonError::into_inner);
        Stamp {
            epoch: local.epoch,
            versions: tags
                .iter()
                .map(|tag| local.versions.get(tag).copied().unwrap_or(0))
                .collect(),
            soft: tags
                .iter()
                .map(|tag| local.soft.get(tag).copied().unwrap_or(0))
                .collect(),
        }
    }

    async fn shared_numbers(&self, prefix: &str, tags: &[String]) -> Result<Vec<u64>, KvError> {
        let keys: Vec<String> = tags.iter().map(|tag| format!("{prefix}{tag}")).collect();
        let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
        Ok(self
            .kv
            .get_many(&keys)
            .await?
            .into_iter()
            .map(|value| {
                value
                    .and_then(|value| std::str::from_utf8(&value).ok()?.parse().ok())
                    .unwrap_or(0)
            })
            .collect())
    }

    /// The shared versions of `tags`, for data kept in the shared store.
    pub async fn shared_stamp(&self, tags: &[String]) -> Result<Stamp, KvError> {
        Ok(Stamp {
            epoch: 0,
            versions: self.shared_numbers(VERSION_PREFIX, tags).await?,
            soft: self.shared_numbers(SOFT_PREFIX, tags).await?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_carries_its_page_and_layout_tags() {
        assert_eq!(
            path_tags("/blog/7/"),
            vec!["path:/blog/7", "layout:/", "layout:/blog", "layout:/blog/7"]
        );
        assert_eq!(path_tags("/"), vec!["path:/", "layout:/"]);
        assert_eq!(revalidated_path_tag("blog", true), "layout:/blog");
        assert_eq!(revalidated_path_tag("/blog/7", false), "path:/blog/7");
    }

    #[tokio::test]
    async fn a_mark_tells_which_tags_were_invalidated_since() {
        let invalidations = Invalidations::start(Kv::memory()).await.expect("started");
        let mark = invalidations.mark();
        let tags = vec!["catalog".to_owned()];
        assert!(!invalidations.invalidated_since(mark, &tags));
        invalidations
            .invalidate(&["other".to_owned()])
            .await
            .expect("invalidated");
        assert!(!invalidations.invalidated_since(mark, &tags));
        invalidations
            .invalidate(&["catalog".to_owned()])
            .await
            .expect("invalidated");
        assert!(invalidations.invalidated_since(mark, &tags));
    }

    #[tokio::test]
    async fn a_mark_older_than_what_is_remembered_counts_as_invalidated() {
        let invalidations = Invalidations::start(Kv::memory()).await.expect("started");
        let mark = invalidations.mark();
        let others: Vec<String> = (0..=REMEMBERED)
            .map(|index| format!("other-{index}"))
            .collect();
        invalidations
            .invalidate(&others)
            .await
            .expect("invalidated");
        assert!(invalidations.invalidated_since(mark, &["catalog".to_owned()]));
    }

    #[tokio::test]
    async fn a_soft_invalidation_leaves_data_stale_until_its_deadline() {
        let invalidations = Invalidations::start(Kv::memory()).await.expect("started");
        let tags = vec!["catalog".to_owned()];
        let stored = invalidations.stamp(&tags);
        invalidations
            .invalidate_stale(&tags, Duration::from_secs(3600))
            .await
            .expect("invalidated");
        assert_eq!(invalidations.currency(&tags, &stored), Currency::Stale);
        // Data fetched afterwards is current again.
        let fresh = invalidations.stamp(&tags);
        assert_eq!(invalidations.currency(&tags, &fresh), Currency::Current);

        invalidations
            .invalidate_stale(&tags, Duration::ZERO)
            .await
            .expect("invalidated");
        assert_eq!(invalidations.currency(&tags, &fresh), Currency::Invalidated);

        let fresh = invalidations.stamp(&tags);
        invalidations.invalidate(&tags).await.expect("invalidated");
        assert_eq!(invalidations.currency(&tags, &fresh), Currency::Invalidated);
    }

    #[tokio::test]
    async fn invalidating_a_tag_changes_its_stamp_only() {
        let invalidations = Invalidations::start(Kv::memory()).await.expect("started");
        let tags = vec!["catalog".to_owned(), "prices".to_owned()];
        let before = invalidations.stamp(&tags);
        invalidations
            .invalidate(&["other".to_owned()])
            .await
            .expect("invalidated");
        assert_eq!(invalidations.stamp(&tags), before);
        invalidations
            .invalidate(&["prices".to_owned()])
            .await
            .expect("invalidated");
        assert_ne!(invalidations.stamp(&tags), before);
    }
}
