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

//! Which parts of the route tree answer a URL.
//!
//! At every node the remaining path is matched against `children` and each
//! `@slot` independently. The result is a plan: for each level, the page or
//! route handler that matched, and for each slot either what matched in it or
//! the `default` to fall back on. Groups consume nothing and compete with
//! their siblings on equal terms, so the most specific match wins wherever in
//! the tree it sits.

use std::collections::BTreeMap;

use percent_encoding::percent_decode_str;
use regex::Regex;
use serde::Serialize;

use crate::manifest::{FileKind, Manifest, Parameter, RouteNode, Segment};
use crate::pattern::{ParamKind, STATIC_RANK};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{directory:?}: the segment expression does not compile: {reason}")]
pub struct ResolverError {
    pub directory: String,
    pub reason: String,
}

/// What finally answers the URL.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Leaf {
    Page,
    Route,
}

/// One level of a resolved URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PlanNode {
    pub directory: String,
    /// The directory's convention files, so the renderer needs nothing else
    /// to compose this level.
    pub files: BTreeMap<FileKind, String>,
    /// What this level contributes to the router state: fixed text, the
    /// captured value, `(group)`, or empty for the root and slots.
    pub segment: String,
    /// The parameters captured at or above this level, which is all its
    /// layout may see: a layout kept across navigations must not depend on
    /// values below it.
    pub params: Vec<(String, ParamValue)>,
    /// Set when this level's own page or route handler answers.
    pub leaf: Option<Leaf>,
    /// What answers below this level in `children`; `None` when the level
    /// answers itself.
    pub children: Option<PlanSlot>,
    pub slots: BTreeMap<String, PlanSlot>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum PlanSlot {
    Matched {
        node: Box<PlanNode>,
    },
    /// Nothing in this slot answers the URL. On a full page load the
    /// `default` renders (or, without one, the URL is not found); on a client
    /// navigation the slot keeps what it showed.
    Unmatched {
        default: Option<String>,
    },
}

/// A parameter's value as the application receives it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum ParamValue {
    Text(String),
    Integer(i64),
    /// The segments a catch-all took, decoded.
    List(Vec<String>),
}

impl From<&str> for ParamValue {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

/// A URL resolved against the route tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Plan {
    pub leaf: Leaf,
    pub params: Vec<(String, ParamValue)>,
    pub root: PlanNode,
    /// Whether every segment of the URL matched fixed text. Rewrites that
    /// apply after static files give way to such routes, not to dynamic ones.
    #[serde(skip)]
    pub exact: bool,
}

impl Plan {
    /// The file of the page or route handler that answers.
    pub fn leaf_file(&self) -> Option<&str> {
        fn walk(node: &PlanNode) -> Option<&str> {
            if let Some(leaf) = node.leaf {
                let kind = match leaf {
                    Leaf::Page => FileKind::Page,
                    Leaf::Route => FileKind::Route,
                };
                return node.files.get(&kind).map(String::as_str);
            }
            let slots = node.children.iter().chain(node.slots.values());
            slots
                .filter_map(|slot| match slot {
                    PlanSlot::Matched { node } => walk(node),
                    PlanSlot::Unmatched { .. } => None,
                })
                .next()
        }
        walk(&self.root)
    }

    /// Whether every unmatched slot has a `default`, which a full page load
    /// needs; otherwise the URL is not found on a hard navigation.
    pub fn renders_on_full_load(&self) -> bool {
        fn complete(node: &PlanNode) -> bool {
            node.children
                .iter()
                .chain(node.slots.values())
                .all(|slot| match slot {
                    PlanSlot::Matched { node } => complete(node),
                    PlanSlot::Unmatched { default } => default.is_some(),
                })
        }
        complete(&self.root)
    }
}

enum Matcher {
    Transparent,
    /// Transparent, for requests to one of these hosts only.
    Host(Vec<String>),
    Static(String),
    Dynamic(Regex, Vec<Parameter>),
    CatchAll(Regex, String, bool),
}

struct Compiled {
    directory: String,
    files: BTreeMap<FileKind, String>,
    matcher: Matcher,
    group: Option<String>,
    rank: u8,
    page: bool,
    route: bool,
    default: Option<String>,
    children: Vec<Compiled>,
    slots: Vec<(String, Compiled)>,
}

/// The route tree, compiled for matching.
pub struct Resolver {
    root: Compiled,
}

/// A match and how specific it was: one rank per URL segment it consumed.
struct Found {
    node: PlanNode,
    params: Vec<(String, ParamValue)>,
    score: Vec<u8>,
    route: bool,
}

impl Resolver {
    pub fn new(manifest: &Manifest) -> Result<Self, ResolverError> {
        Ok(Self {
            root: compile(&manifest.root)?,
        })
    }

    /// The plan for `path` on no particular host: host groups never match.
    pub fn resolve(&self, path: &str) -> Option<Plan> {
        self.resolve_for(path, None)
    }

    /// The plan for `path` requested from `host` (without its port). Routes
    /// in a host group for that host are preferred to all others.
    pub fn resolve_for(&self, path: &str, host: Option<&str>) -> Option<Plan> {
        let segments: Vec<&str> = path
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect();
        let host = host.map(str::to_ascii_lowercase);
        let found = enter(&self.root, "", &[], &segments, host.as_deref())?;
        let leaf = if found.route { Leaf::Route } else { Leaf::Page };
        Some(Plan {
            leaf,
            exact: found.score.iter().all(|rank| *rank == STATIC_RANK),
            params: found.params,
            root: found.node,
        })
    }
}

fn compile(node: &RouteNode) -> Result<Compiled, ResolverError> {
    let failed = |error: regex::Error| ResolverError {
        directory: node.directory.clone(),
        reason: error.to_string(),
    };
    let (matcher, group, rank) = match &node.segment {
        Segment::Root | Segment::Slot { .. } => (Matcher::Transparent, None, 0),
        Segment::Group { name } => (Matcher::Transparent, Some(name.clone()), 0),
        Segment::Host { hosts } => (
            Matcher::Host(hosts.clone()),
            Some(format!("host={}", hosts.join(","))),
            0,
        ),
        Segment::Static { text } => (Matcher::Static(text.clone()), None, 0),
        Segment::Dynamic {
            expression,
            parameters,
            rank,
        } => (
            Matcher::Dynamic(Regex::new(expression).map_err(failed)?, parameters.clone()),
            None,
            *rank,
        ),
        Segment::CatchAll {
            expression,
            parameter,
            optional,
            rank,
        } => (
            Matcher::CatchAll(
                Regex::new(expression).map_err(failed)?,
                parameter.clone(),
                *optional,
            ),
            None,
            *rank,
        ),
    };
    Ok(Compiled {
        directory: node.directory.clone(),
        files: node.files.clone(),
        matcher,
        group,
        rank,
        page: node.files.contains_key(&FileKind::Page),
        route: node.files.contains_key(&FileKind::Route),
        default: node.file(FileKind::Default).map(str::to_owned),
        children: node
            .children
            .iter()
            .map(compile)
            .collect::<Result<_, _>>()?,
        slots: node
            .slots
            .iter()
            .map(|(name, slot)| Ok((name.clone(), compile(slot)?)))
            .collect::<Result<_, ResolverError>>()?,
    })
}

fn decode(value: &str) -> String {
    percent_decode_str(value).decode_utf8_lossy().into_owned()
}

type Params = Vec<(String, ParamValue)>;

/// Match `rest` below `node`, whose own segment (`segment`) is already
/// consumed. `scope` holds the parameters captured at or above `node`.
fn enter(
    node: &Compiled,
    segment: &str,
    scope: &[(String, ParamValue)],
    rest: &[&str],
    host: Option<&str>,
) -> Option<Found> {
    let mut params: Params = Vec::new();
    let mut score = Vec::new();
    let mut route = false;

    // A host's own routes answer its requests before everything else at this
    // level, the level's own page and more specific routes for all hosts
    // included: that is what giving a host routes means.
    let for_host = host.and_then(|_| {
        node.children
            .iter()
            .filter(|child| matches!(child.matcher, Matcher::Host(_)))
            .filter_map(|child| try_child(child, scope, rest, host))
            .min_by(|left, right| left.score.cmp(&right.score))
    });
    let (leaf, children) = if let Some(found) = for_host {
        params.extend(found.params);
        score = found.score;
        route = found.route;
        (
            None,
            Some(PlanSlot::Matched {
                node: Box::new(found.node),
            }),
        )
    } else if rest.is_empty() && (node.page || node.route) {
        route = node.route;
        (
            Some(if node.route { Leaf::Route } else { Leaf::Page }),
            None,
        )
    } else {
        match best_child(node, scope, rest, host) {
            Some(found) => {
                params.extend(found.params);
                score = found.score;
                route = found.route;
                (
                    None,
                    Some(PlanSlot::Matched {
                        node: Box::new(found.node),
                    }),
                )
            }
            None => (
                None,
                Some(PlanSlot::Unmatched {
                    default: node.default.clone(),
                }),
            ),
        }
    };
    let children_matched = leaf.is_some() || matches!(children, Some(PlanSlot::Matched { .. }));

    let mut slots = BTreeMap::new();
    let mut slot_matched = false;
    for (name, slot) in &node.slots {
        let plan = match enter(slot, "", scope, rest, host) {
            Some(found) => {
                slot_matched = true;
                if !children_matched && score.is_empty() {
                    score = found.score;
                }
                for (key, value) in found.params {
                    if !params.iter().any(|(existing, _)| *existing == key) {
                        params.push((key, value));
                    }
                }
                PlanSlot::Matched {
                    node: Box::new(found.node),
                }
            }
            None => PlanSlot::Unmatched {
                default: slot.default.clone(),
            },
        };
        slots.insert(name.clone(), plan);
    }

    if !children_matched && !slot_matched {
        return None;
    }
    if !children_matched {
        route = false;
    }
    Some(Found {
        node: PlanNode {
            directory: node.directory.clone(),
            files: node.files.clone(),
            segment: segment.to_owned(),
            params: scope.to_vec(),
            leaf,
            children,
            slots,
        },
        params,
        score,
        route,
    })
}

/// The most specific child that answers `rest`. Host groups are not among
/// them: [`enter`] tries those first, and gets here only when none matched.
fn best_child(
    node: &Compiled,
    scope: &[(String, ParamValue)],
    rest: &[&str],
    host: Option<&str>,
) -> Option<Found> {
    let mut best: Option<Found> = None;
    for child in &node.children {
        if matches!(child.matcher, Matcher::Host(_)) {
            continue;
        }
        let Some(found) = try_child(child, scope, rest, host) else {
            continue;
        };
        let better = best
            .as_ref()
            .is_none_or(|current| found.score < current.score);
        if better {
            best = Some(found);
        }
    }
    best
}

fn with(scope: &[(String, ParamValue)], own: &[(String, ParamValue)]) -> Params {
    scope.iter().chain(own).cloned().collect()
}

fn try_child(
    child: &Compiled,
    scope: &[(String, ParamValue)],
    rest: &[&str],
    host: Option<&str>,
) -> Option<Found> {
    let label = || {
        child
            .group
            .as_ref()
            .map(|name| format!("({name})"))
            .unwrap_or_default()
    };
    match &child.matcher {
        Matcher::Transparent => enter(child, &label(), scope, rest, host),
        Matcher::Host(hosts) => {
            let host = host?;
            if !hosts.iter().any(|candidate| candidate == host) {
                return None;
            }
            enter(child, &label(), scope, rest, Some(host))
        }
        Matcher::Static(text) => {
            let (first, after) = rest.split_first()?;
            if first != text {
                return None;
            }
            let mut found = enter(child, first, scope, after, host)?;
            found.score.insert(0, child.rank);
            Some(found)
        }
        Matcher::Dynamic(expression, names) => {
            let (first, after) = rest.split_first()?;
            let captures = expression.captures(first)?;
            let own: Params = names
                .iter()
                .filter_map(|parameter| {
                    let text = decode(captures.name(&parameter.name)?.as_str());
                    let value = match parameter.kind {
                        ParamKind::Integer => text
                            .parse()
                            .map_or(ParamValue::Text(text), ParamValue::Integer),
                        ParamKind::Text => ParamValue::Text(text),
                    };
                    Some((parameter.name.clone(), value))
                })
                .collect();
            let mut found = enter(child, &decode(first), &with(scope, &own), after, host)?;
            let mut params = own;
            params.append(&mut found.params);
            found.params = params;
            found.score.insert(0, child.rank);
            Some(found)
        }
        Matcher::CatchAll(expression, name, optional) => {
            if rest.is_empty() {
                if !optional {
                    return None;
                }
                let mut found = enter(child, "", scope, rest, host)?;
                found.score.insert(0, child.rank);
                return Some(found);
            }
            let joined = rest.join("/");
            if !expression.is_match(&joined) {
                return None;
            }
            let parts: Vec<String> = rest.iter().map(|part| decode(part)).collect();
            let own = vec![(name.clone(), ParamValue::List(parts.clone()))];
            let mut found = enter(child, &parts.join("/"), &with(scope, &own), &[], host)?;
            found
                .params
                .insert(0, (name.clone(), ParamValue::List(parts)));
            let mut score = vec![child.rank; rest.len()];
            score.append(&mut found.score);
            found.score = score;
            Some(found)
        }
    }
}
