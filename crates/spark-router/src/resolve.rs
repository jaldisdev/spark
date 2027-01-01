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

//! Which parts of the route tree answer a URL.
//!
//! The request's host picks the tree: its own, if hosts are configured and
//! it is one of them, or the default one answering all others. Rust middleware
//! may pick a tree itself instead, for hosts no configuration can list.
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

use crate::manifest::{
    DEFAULT_TREE, FileKind, InterceptBase, Manifest, Parameter, RouteNode, Segment, Tree,
};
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
    /// The tree that answered when it is not the default one: a configured
    /// host's, or one middleware picked.
    pub host: Option<String>,
    pub leaf: Leaf,
    pub params: Vec<(String, ParamValue)>,
    pub root: PlanNode,
    /// Whether every segment of the URL matched fixed text. Rewrites that
    /// apply after static files give way to such routes, not to dynamic ones.
    #[serde(skip)]
    pub exact: bool,
    /// Whether an intercepting route answers, in a slot over the page the
    /// browser shows, rather than the URL's own page.
    pub intercepted: bool,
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
    interceptors: Vec<(InterceptBase, Compiled)>,
}

struct CompiledTree {
    name: String,
    hosts: Vec<String>,
    root: Compiled,
}

/// The route trees, compiled for matching.
pub struct Resolver {
    trees: Vec<CompiledTree>,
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
        let compile_tree = |tree: &Tree| {
            Ok(CompiledTree {
                name: tree.name.clone(),
                hosts: tree.hosts.clone(),
                root: compile(&tree.root)?,
            })
        };
        Ok(Self {
            trees: manifest
                .trees
                .iter()
                .map(compile_tree)
                .collect::<Result<_, ResolverError>>()?,
        })
    }

    /// The plan for `path` on no particular host: the tree for hosts without
    /// one of their own answers.
    pub fn resolve(&self, path: &str) -> Option<Plan> {
        self.resolve_for(path, None)
    }

    /// The plan for `path` requested from `host` (without its port), from
    /// the tree for that host.
    pub fn resolve_for(&self, path: &str, host: Option<&str>) -> Option<Plan> {
        self.resolve_in(path, host, None)
    }

    /// The plan for `path` from the tree named `tree` when one is given, as
    /// middleware may choose, otherwise from the tree for `host`.
    pub fn resolve_in(&self, path: &str, host: Option<&str>, tree: Option<&str>) -> Option<Plan> {
        let tree = self.tree_for(host, tree)?;
        let segments = split(path);
        let found = enter(&tree.root, "", &[], &segments)?;
        let leaf = if found.route { Leaf::Route } else { Leaf::Page };
        Some(Plan {
            host: (!is_default(&tree.name)).then(|| tree.name.clone()),
            leaf,
            exact: found.score.iter().all(|rank| *rank == STATIC_RANK),
            params: found.params,
            root: found.node,
            intercepted: false,
        })
    }

    /// The plan for a client navigation from `from` to `to` when an
    /// intercepting route answers it: the plan of `from`, with the
    /// intercepting route in its slot and every other outlet left as the
    /// browser shows it. Of the layouts `from` shows, the deepest one with an
    /// intercepting route for `to` wins.
    pub fn resolve_intercepted(
        &self,
        from: &str,
        to: &str,
        host: Option<&str>,
        tree: Option<&str>,
    ) -> Option<Plan> {
        let tree = self.tree_for(host, tree)?;
        let from_segments = split(from);
        let to_segments = split(to);
        let shown = enter(&tree.root, "", &[], &from_segments)?;

        // The levels `from` shows in `children`, and how many URL segments
        // each has consumed.
        let mut levels: Vec<(&Compiled, &PlanNode, usize)> = Vec::new();
        let mut compiled = &tree.root;
        let mut node = &shown.node;
        let mut depth = 0;
        loop {
            levels.push((compiled, node, depth));
            let Some(PlanSlot::Matched { node: next }) = &node.children else {
                break;
            };
            let Some(child) = compiled
                .children
                .iter()
                .find(|child| child.directory == next.directory)
            else {
                break;
            };
            depth += match child.matcher {
                Matcher::Transparent => 0,
                Matcher::Static(_) | Matcher::Dynamic(..) => 1,
                Matcher::CatchAll(..) => from_segments.len().saturating_sub(depth),
            };
            compiled = child;
            node = next;
        }

        for (index, (owner, owner_node, depth)) in levels.iter().enumerate().rev() {
            let mut best: Option<(&str, &Compiled, Found)> = None;
            for (name, slot) in &owner.slots {
                for (base, interceptor) in &slot.interceptors {
                    let Some(length) = base.length(*depth) else {
                        continue;
                    };
                    let (Some(shared), Some(shown_prefix)) =
                        (to_segments.get(..length), from_segments.get(..length))
                    else {
                        continue;
                    };
                    if shared != shown_prefix {
                        continue;
                    }
                    let rest = to_segments.get(length..).unwrap_or_default();
                    let scope = levels
                        .iter()
                        .take(index + 1)
                        .rev()
                        .find(|(_, _, level_depth)| *level_depth <= length)
                        .map_or(&[][..], |(_, level, _)| level.params.as_slice());
                    let Some(found) = try_child(interceptor, scope, rest) else {
                        continue;
                    };
                    if found.route {
                        continue;
                    }
                    let mut params = scope.to_vec();
                    params.extend(found.params.iter().cloned());
                    let found = Found { params, ..found };
                    let better = best
                        .as_ref()
                        .is_none_or(|(_, _, current)| found.score < current.score);
                    if better {
                        best = Some((name, slot, found));
                    }
                }
            }
            let Some((name, slot, found)) = best else {
                continue;
            };
            let opened = PlanNode {
                directory: slot.directory.clone(),
                files: slot.files.clone(),
                segment: String::new(),
                params: owner_node.params.clone(),
                leaf: None,
                children: Some(PlanSlot::Matched {
                    node: Box::new(found.node),
                }),
                slots: kept(slot),
            };
            let mut level = PlanNode {
                leaf: None,
                children: Some(PlanSlot::Unmatched {
                    default: owner.default.clone(),
                }),
                slots: kept(owner),
                ..(*owner_node).clone()
            };
            level.slots.insert(
                name.to_owned(),
                PlanSlot::Matched {
                    node: Box::new(opened),
                },
            );
            for (above, above_node, _) in levels.iter().take(index).rev() {
                level = PlanNode {
                    children: Some(PlanSlot::Matched {
                        node: Box::new(level),
                    }),
                    slots: kept(above),
                    ..(*above_node).clone()
                };
            }
            return Some(Plan {
                host: (!is_default(&tree.name)).then(|| tree.name.clone()),
                leaf: Leaf::Page,
                params: found.params,
                root: level,
                exact: false,
                intercepted: true,
            });
        }
        None
    }

    /// The directory of the root of the tree that answers, chosen as for
    /// [`Self::resolve_in`], for rendering its not-found page when no route
    /// matches; `None` when no tree does.
    pub fn root_directory(&self, host: Option<&str>, tree: Option<&str>) -> Option<&str> {
        self.tree_for(host, tree)
            .map(|tree| tree.root.directory.as_str())
    }

    /// Whether a tree of that name exists, for checking what middleware picks.
    pub fn has_tree(&self, name: &str) -> bool {
        self.trees.iter().any(|tree| tree.name == name)
    }

    fn tree_for(&self, host: Option<&str>, tree: Option<&str>) -> Option<&CompiledTree> {
        if let Some(name) = tree {
            return self.trees.iter().find(|tree| tree.name == name);
        }
        let host = host.map(str::to_ascii_lowercase);
        let own = host.as_deref().and_then(|host| {
            self.trees
                .iter()
                .find(|tree| tree.hosts.iter().any(|candidate| candidate == host))
        });
        own.or_else(|| self.trees.iter().find(|tree| is_default(&tree.name)))
    }
}

fn split(path: &str) -> Vec<&str> {
    path.split('/')
        .filter(|segment| !segment.is_empty())
        .collect()
}

/// Every slot of `node` left as the browser shows it.
fn kept(node: &Compiled) -> BTreeMap<String, PlanSlot> {
    node.slots
        .iter()
        .map(|(name, slot)| {
            (
                name.clone(),
                PlanSlot::Unmatched {
                    default: slot.default.clone(),
                },
            )
        })
        .collect()
}

/// The tree answering hosts without one of their own: the only tree, or with
/// configured hosts the one named `default`.
fn is_default(name: &str) -> bool {
    name.is_empty() || name == DEFAULT_TREE
}

fn compile(node: &RouteNode) -> Result<Compiled, ResolverError> {
    let failed = |error: regex::Error| ResolverError {
        directory: node.directory.clone(),
        reason: error.to_string(),
    };
    let (matcher, group, rank) = match &node.segment {
        Segment::Root | Segment::Slot { .. } => (Matcher::Transparent, None, 0),
        Segment::Group { name } => (Matcher::Transparent, Some(name.clone()), 0),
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
        interceptors: node
            .interceptors
            .iter()
            .map(|interceptor| Ok((interceptor.base, compile(&interceptor.node)?)))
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
) -> Option<Found> {
    let mut params: Params = Vec::new();
    let mut score = Vec::new();
    let mut route = false;

    let (leaf, children) = if rest.is_empty() && (node.page || node.route) {
        route = node.route;
        (
            Some(if node.route { Leaf::Route } else { Leaf::Page }),
            None,
        )
    } else {
        match best_child(node, scope, rest) {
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
        let plan = match enter(slot, "", scope, rest) {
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

/// The most specific child that answers `rest`.
fn best_child(node: &Compiled, scope: &[(String, ParamValue)], rest: &[&str]) -> Option<Found> {
    let mut best: Option<Found> = None;
    for child in &node.children {
        let Some(found) = try_child(child, scope, rest) else {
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

fn try_child(child: &Compiled, scope: &[(String, ParamValue)], rest: &[&str]) -> Option<Found> {
    let label = || {
        child
            .group
            .as_ref()
            .map(|name| format!("({name})"))
            .unwrap_or_default()
    };
    match &child.matcher {
        Matcher::Transparent => enter(child, &label(), scope, rest),
        Matcher::Static(text) => {
            let (first, after) = rest.split_first()?;
            if first != text {
                return None;
            }
            let mut found = enter(child, first, scope, after)?;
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
            let mut found = enter(child, &decode(first), &with(scope, &own), after)?;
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
                let mut found = enter(child, "", scope, rest)?;
                found.score.insert(0, child.rank);
                return Some(found);
            }
            let joined = rest.join("/");
            if !expression.is_match(&joined) {
                return None;
            }
            let parts: Vec<String> = rest.iter().map(|part| decode(part)).collect();
            let own = vec![(name.clone(), ParamValue::List(parts.clone()))];
            let mut found = enter(child, &parts.join("/"), &with(scope, &own), &[])?;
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
