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

#![allow(clippy::expect_used, clippy::panic, clippy::print_stderr)]

use std::process::{Child, Command, Stdio};
use std::time::Duration;

use bytes::Bytes;
use spark_kv::{Delivery, Kv};

/// A Redis server for one test, stopped when dropped.
struct RedisServer {
    child: Child,
    url: String,
}

impl Drop for RedisServer {
    fn drop(&mut self) {
        if let Err(error) = self.child.kill() {
            eprintln!("stopping redis-server failed: {error}");
        }
        if let Err(error) = self.child.wait() {
            eprintln!("waiting for redis-server failed: {error}");
        }
    }
}

async fn redis_server() -> Option<RedisServer> {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("a free port")
        .port();
    let child = match Command::new("redis-server")
        .args([
            "--port",
            &port.to_string(),
            "--save",
            "",
            "--appendonly",
            "no",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            eprintln!(
                "skipping the Redis half of this test: redis-server could not start ({error})"
            );
            return None;
        }
    };
    let server = RedisServer {
        child,
        url: format!("redis://127.0.0.1:{port}"),
    };
    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            return Some(server);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("redis-server did not start listening");
}

async fn stores() -> (Vec<Kv>, Option<RedisServer>) {
    let mut stores = vec![Kv::memory()];
    let server = redis_server().await;
    if let Some(server) = &server {
        stores.push(Kv::connect(&server.url).await.expect("connected"));
    }
    (stores, server)
}

#[tokio::test]
async fn values_are_stored_read_and_removed() {
    let (stores, _server) = stores().await;
    for kv in stores {
        let label = format!("{kv:?}");
        assert_eq!(kv.get("missing").await.expect("read"), None, "{label}");
        kv.set("greeting", Bytes::from_static(b"hello"), None)
            .await
            .expect("written");
        assert_eq!(
            kv.get("greeting").await.expect("read"),
            Some(Bytes::from_static(b"hello")),
            "{label}"
        );
        assert_eq!(
            kv.get_many(&["greeting", "missing"]).await.expect("read"),
            vec![Some(Bytes::from_static(b"hello")), None],
            "{label}"
        );
        assert!(kv.delete("greeting").await.expect("removed"), "{label}");
        assert!(!kv.delete("greeting").await.expect("removed"), "{label}");
        assert_eq!(kv.get("greeting").await.expect("read"), None, "{label}");
    }
}

#[tokio::test]
async fn counters_count_up() {
    let (stores, _server) = stores().await;
    for kv in stores {
        let label = format!("{kv:?}");
        assert_eq!(kv.increment("visits").await.expect("counted"), 1, "{label}");
        assert_eq!(kv.increment("visits").await.expect("counted"), 2, "{label}");
        assert_eq!(
            kv.get("visits").await.expect("read"),
            Some(Bytes::from_static(b"2")),
            "{label}"
        );
    }
}

#[tokio::test]
async fn values_expire() {
    let (stores, _server) = stores().await;
    for kv in stores {
        let label = format!("{kv:?}");
        kv.set(
            "short",
            Bytes::from_static(b"lived"),
            Some(Duration::from_millis(50)),
        )
        .await
        .expect("written");
        assert!(kv.get("short").await.expect("read").is_some(), "{label}");
        tokio::time::sleep(Duration::from_millis(120)).await;
        assert_eq!(kv.get("short").await.expect("read"), None, "{label}");
    }
}

#[tokio::test]
async fn prefixes_keep_applications_apart() {
    let (stores, _server) = stores().await;
    for kv in stores {
        let other = kv.clone().with_prefix("other:");
        kv.set("shared-name", Bytes::from_static(b"mine"), None)
            .await
            .expect("written");
        assert_eq!(other.get("shared-name").await.expect("read"), None);
    }
}

#[tokio::test]
async fn messages_reach_subscribers() {
    let (stores, _server) = stores().await;
    for kv in stores {
        let label = format!("{kv:?}");
        let mut first = kv.subscribe("news").await.expect("subscribed");
        let mut second = kv.subscribe("news").await.expect("subscribed");
        kv.publish("news", Bytes::from_static(b"hello"))
            .await
            .expect("published");
        for subscription in [&mut first, &mut second] {
            let delivery = tokio::time::timeout(Duration::from_secs(2), subscription.next())
                .await
                .expect("delivered in time");
            assert_eq!(
                delivery,
                Some(Delivery::Message(Bytes::from_static(b"hello"))),
                "{label}"
            );
        }
    }
}

#[tokio::test]
async fn a_lost_subscription_comes_back_and_says_so() {
    let Some(server) = redis_server().await else {
        return;
    };
    let kv = Kv::connect(&server.url).await.expect("connected");
    let mut subscription = kv.subscribe("news").await.expect("subscribed");

    // Cut every client connection, as a Redis restart or failover would.
    let mut admin = redis::Client::open(server.url.as_str())
        .expect("an address")
        .get_multiplexed_async_connection()
        .await
        .expect("connected");
    let () = redis::cmd("CLIENT")
        .arg("KILL")
        .arg("TYPE")
        .arg("pubsub")
        .query_async(&mut admin)
        .await
        .expect("killed");

    let delivery = tokio::time::timeout(Duration::from_secs(5), subscription.next())
        .await
        .expect("reconnected in time");
    assert_eq!(delivery, Some(Delivery::Reconnected));
    kv.publish("news", Bytes::from_static(b"again"))
        .await
        .expect("published");
    let delivery = tokio::time::timeout(Duration::from_secs(2), subscription.next())
        .await
        .expect("delivered in time");
    assert_eq!(
        delivery,
        Some(Delivery::Message(Bytes::from_static(b"again")))
    );
}
