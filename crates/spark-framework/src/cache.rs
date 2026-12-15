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

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, PoisonError, RwLock};

use bytes::Bytes;
use spark_kv::{Delivery, Kv, KvError};

const CHANNEL: &str = "invalidations";
const VERSION_PREFIX: &str = "tag:";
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
    }
    let payload = serde_json::to_vec(tags)
        .map_err(|error| KvError::Command(format!("encoding the tags failed: {error}")))?;
    kv.publish(CHANNEL, Bytes::from(payload)).await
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
}

#[derive(Default)]
struct Local {
    epoch: u64,
    versions: HashMap<String, u64>,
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
                            match serde_json::from_slice::<Vec<String>>(&payload) {
                                Ok(tags) => invalidations.bump(&tags),
                                Err(error) => {
                                    tracing::warn!(%error, "ignoring an invalidation message that is not a list of tags");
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
            local.sequence += 1;
            let sequence = local.sequence;
            local.recent.push_back((sequence, tag.clone()));
            if local.recent.len() > REMEMBERED {
                local.recent.pop_front();
            }
        }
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
        }
    }

    /// The shared versions of `tags`, for data kept in the shared store.
    pub async fn shared_stamp(&self, tags: &[String]) -> Result<Stamp, KvError> {
        let keys: Vec<String> = tags
            .iter()
            .map(|tag| format!("{VERSION_PREFIX}{tag}"))
            .collect();
        let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
        let versions = self
            .kv
            .get_many(&keys)
            .await?
            .into_iter()
            .map(|value| {
                value
                    .and_then(|value| std::str::from_utf8(&value).ok()?.parse().ok())
                    .unwrap_or(0)
            })
            .collect();
        Ok(Stamp { epoch: 0, versions })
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
