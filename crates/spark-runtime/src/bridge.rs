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

//! Hands requests to the application's `(Request) => Response` handler and
//! carries the response back out.
//!
//! Each request in flight is an exchange keyed by a number. JavaScript pulls
//! the request description once, reports the response head once, and then
//! pushes body chunks through a bounded channel: when the HTTP side stops
//! reading, `op_spark_response_chunk` stops resolving and the handler's stream
//! stops being pulled, so a slow client slows the renderer instead of growing
//! a buffer.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use bytes::Bytes;
use deno_core::{JsBuffer, OpState, op2};
use deno_error::JsErrorBox;
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};

use crate::command::RequestInfo;

/// How many body chunks may wait between the renderer and the connection.
const BODY_CHANNEL_DEPTH: usize = 16;

#[derive(Debug, Clone, Serialize)]
pub struct BridgeRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    /// JSON handed to the handler as its second argument: what the server
    /// already decided about the request, such as the resolved route. Kept
    /// apart from the headers so a client can never supply it.
    pub context: Option<String>,
}

/// The request body as the connection delivers it. Chunks are pulled by the
/// handler's `Request` stream, so an upload is never buffered whole.
pub type RequestBody = mpsc::Receiver<Result<Bytes, String>>;

#[derive(Serialize)]
struct RequestDescription {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    #[serde(rename = "hasBody")]
    has_body: bool,
    context: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponseHead {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

/// Raised when the handler threw, returned something other than a
/// `Response`, or its body stream failed. The message includes the stack.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct HandlerError {
    pub message: String,
}

/// The two halves of a response as the HTTP side consumes them.
pub struct PendingResponse {
    pub head: oneshot::Receiver<Result<ResponseHead, HandlerError>>,
    pub body: mpsc::Receiver<Result<Bytes, HandlerError>>,
}

struct Exchange {
    request: Option<BridgeRequest>,
    info: Arc<RequestInfo>,
    request_body: Option<RequestBody>,
    has_body: bool,
    head: Option<oneshot::Sender<Result<ResponseHead, HandlerError>>>,
    body: mpsc::Sender<Result<Bytes, HandlerError>>,
}

/// Requests an isolate has taken on and not answered in full. Requests
/// waiting for room are told whenever one ends.
#[derive(Debug, Default)]
pub struct Load {
    count: AtomicUsize,
    finished: Option<Arc<tokio::sync::Notify>>,
}

impl Load {
    pub fn new(finished: Option<Arc<tokio::sync::Notify>>) -> Self {
        Self {
            count: AtomicUsize::new(0),
            finished,
        }
    }

    pub fn current(&self) -> usize {
        self.count.load(Ordering::Relaxed)
    }

    pub(crate) fn started(&self) {
        self.count.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn finished(&self, requests: usize) {
        if requests == 0 {
            return;
        }
        self.count.fetch_sub(requests, Ordering::Relaxed);
        if let Some(finished) = &self.finished {
            for _ in 0..requests {
                finished.notify_one();
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Exchanges {
    next_id: u32,
    open: HashMap<u32, Exchange>,
    /// Counts requests until their response has ended. Whoever hands a request
    /// over increments it; the exchange decrements it when it closes.
    load: Option<Arc<Load>>,
}

impl Drop for Exchanges {
    fn drop(&mut self) {
        if let Some(load) = &self.load {
            load.finished(self.open.len());
        }
    }
}

impl Exchanges {
    pub(crate) fn open(
        &mut self,
        request: BridgeRequest,
        request_body: Option<RequestBody>,
    ) -> (u32, PendingResponse) {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1);
        let (head_sender, head) = oneshot::channel();
        let (body_sender, body) = mpsc::channel(BODY_CHANNEL_DEPTH);
        self.open.insert(
            id,
            Exchange {
                info: Arc::new(RequestInfo {
                    method: request.method.clone(),
                    url: request.url.clone(),
                    headers: request.headers.clone(),
                }),
                request: Some(request),
                has_body: request_body.is_some(),
                request_body,
                head: Some(head_sender),
                body: body_sender,
            },
        );
        (id, PendingResponse { head, body })
    }

    pub(crate) fn request_info(&self, id: u32) -> Option<Arc<RequestInfo>> {
        self.open
            .get(&id)
            .map(|exchange| Arc::clone(&exchange.info))
    }

    pub(crate) fn count_load_in(&mut self, load: Arc<Load>) {
        self.load = Some(load);
    }

    fn close(&mut self, id: u32) -> Option<Exchange> {
        let exchange = self.open.remove(&id);
        if exchange.is_some()
            && let Some(load) = &self.load
        {
            load.finished(1);
        }
        exchange
    }

    fn get(&mut self, id: u32) -> Result<&mut Exchange, JsErrorBox> {
        self.open
            .get_mut(&id)
            .ok_or_else(|| JsErrorBox::type_error(format!("no request {id} is in flight")))
    }
}

#[op2]
#[serde]
pub(crate) fn op_spark_request_take(
    state: &mut OpState,
    #[smi] id: u32,
) -> Result<RequestDescription, JsErrorBox> {
    let exchange = state.borrow_mut::<Exchanges>().get(id)?;
    let request = exchange
        .request
        .take()
        .ok_or_else(|| JsErrorBox::type_error(format!("request {id} was already taken")))?;
    Ok(RequestDescription {
        method: request.method,
        url: request.url,
        headers: request.headers,
        has_body: exchange.has_body,
        context: request.context,
    })
}

/// The next chunk of the request body; empty once the body is complete.
#[op2]
#[buffer]
pub(crate) async fn op_spark_request_chunk(
    state: Rc<RefCell<OpState>>,
    #[smi] id: u32,
) -> Result<Vec<u8>, JsErrorBox> {
    // The receiver is taken out for the wait so the state is not borrowed
    // across it; a body is read by one stream, so nothing else needs it then.
    let Some(mut body) = state
        .borrow_mut()
        .borrow_mut::<Exchanges>()
        .get(id)?
        .request_body
        .take()
    else {
        return Ok(Vec::new());
    };
    let next = loop {
        match body.recv().await {
            Some(Ok(chunk)) if chunk.is_empty() => continue,
            Some(Ok(chunk)) => break Some(chunk),
            Some(Err(reason)) => {
                return Err(JsErrorBox::generic(format!(
                    "reading the request body failed: {reason}"
                )));
            }
            None => break None,
        }
    };
    match next {
        Some(chunk) => {
            if let Ok(exchange) = state.borrow_mut().borrow_mut::<Exchanges>().get(id) {
                exchange.request_body = Some(body);
            }
            Ok(chunk.to_vec())
        }
        None => Ok(Vec::new()),
    }
}

#[op2]
pub(crate) fn op_spark_response_head(
    state: &mut OpState,
    #[smi] id: u32,
    #[smi] status: u16,
    #[serde] headers: Vec<(String, String)>,
) -> Result<(), JsErrorBox> {
    let exchange = state.borrow_mut::<Exchanges>().get(id)?;
    let sender = exchange
        .head
        .take()
        .ok_or_else(|| JsErrorBox::type_error(format!("request {id} already has a response")))?;
    if sender.send(Ok(ResponseHead { status, headers })).is_err() {
        tracing::debug!(id, "the client left before the response head was ready");
    }
    Ok(())
}

/// Resolves once the chunk is queued. Returns `false` when nobody is reading
/// any more, so the handler can stop producing.
#[op2]
pub(crate) async fn op_spark_response_chunk(
    state: Rc<RefCell<OpState>>,
    #[smi] id: u32,
    #[buffer] chunk: JsBuffer,
) -> Result<bool, JsErrorBox> {
    let sender = state
        .borrow_mut()
        .borrow_mut::<Exchanges>()
        .get(id)?
        .body
        .clone();
    Ok(sender
        .send(Ok(Bytes::copy_from_slice(&chunk)))
        .await
        .is_ok())
}

#[op2(fast)]
pub(crate) fn op_spark_response_end(state: &mut OpState, #[smi] id: u32) {
    state.borrow_mut::<Exchanges>().close(id);
}

#[op2(fast)]
pub(crate) fn op_spark_response_error(
    state: &mut OpState,
    #[smi] id: u32,
    #[string] message: &str,
) {
    let Some(mut exchange) = state.borrow_mut::<Exchanges>().close(id) else {
        return;
    };
    let error = HandlerError {
        message: message.to_owned(),
    };
    match exchange.head.take() {
        Some(head) => {
            if head.send(Err(error)).is_err() {
                tracing::debug!(id, "the client left before the handler failed");
            }
        }
        None => {
            if exchange.body.try_send(Err(error)).is_err() {
                tracing::debug!(id, "the handler failed mid-body after the client left");
            }
        }
    }
}
