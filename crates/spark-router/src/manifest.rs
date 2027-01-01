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

//! The route trees of an application, discovered from its `src/app`
//! directory.
//!
//! Without configured hosts, `src/app` is the one tree. With them, every host
//! has its tree in `src/app/<name>`, and `src/app/default` answers every other
//! host.
//!
//! Every directory is a node. Its name decides what it contributes to a URL:
//!
//! - `about` — fixed text; `[id:int]`, `[file].json` — a parameter
//! - `[...rest]`, `[[...rest]]` — the rest of the path
//! - `(group)` — nothing; it organises routes and may carry a layout
//! - `@slot` — a parallel route rendered beside `children` by the layout
//! - `_private`, `.hidden` — ignored, for colocated components
//!
//! Files named after a convention (`page`, `layout`, `default`, …) give the
//! node its behaviour; any other file is ignored. Siblings are kept in the
//! order they are tried: the most specific first.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::pattern::{Converters, ParamKind, PatternError, SegmentRank, parse};

/// A file convention, and the base name it is written with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileKind {
    Page,
    Layout,
    Template,
    Default,
    Loading,
    Error,
    GlobalError,
    NotFound,
    Forbidden,
    Unauthorized,
    Route,
    Middleware,
}

impl FileKind {
    const ALL: [Self; 12] = [
        Self::Page,
        Self::Layout,
        Self::Template,
        Self::Default,
        Self::Loading,
        Self::Error,
        Self::GlobalError,
        Self::NotFound,
        Self::Forbidden,
        Self::Unauthorized,
        Self::Route,
        Self::Middleware,
    ];

    pub fn base_name(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Layout => "layout",
            Self::Template => "template",
            Self::Default => "default",
            Self::Loading => "loading",
            Self::Error => "error",
            Self::GlobalError => "global-error",
            Self::NotFound => "not-found",
            Self::Forbidden => "forbidden",
            Self::Unauthorized => "unauthorized",
            Self::Route => "route",
            Self::Middleware => "middleware",
        }
    }

    fn from_base_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.base_name() == name)
    }

    /// Native route handlers and middleware may be Rust; everything else is a
    /// component or module and must be JavaScript or TypeScript.
    fn accepts_extension(self, extension: &str) -> bool {
        match extension {
            "tsx" | "ts" | "jsx" | "js" => true,
            "rs" => matches!(self, Self::Route | Self::Middleware),
            _ => false,
        }
    }
}

/// What a directory contributes to a URL.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Segment {
    /// The routes directory itself.
    Root,
    Static {
        text: String,
    },
    /// One path segment matched by an expression, e.g. `[id:int]` or
    /// `[file].json`.
    Dynamic {
        /// An expression the whole segment must match; named groups are the
        /// parameters.
        expression: String,
        parameters: Vec<Parameter>,
        rank: u8,
    },
    /// The rest of the path; `optional` when it may be empty.
    CatchAll {
        expression: String,
        parameter: String,
        optional: bool,
        rank: u8,
    },
    Group {
        name: String,
    },
    Slot {
        name: String,
    },
}

impl Segment {
    /// The order siblings are tried in. Groups contribute nothing and are
    /// ordered by what they contain, so they sort with fixed text.
    fn rank(&self) -> SegmentRank {
        match self {
            Self::Root | Self::Static { .. } | Self::Group { .. } | Self::Slot { .. } => {
                SegmentRank(0)
            }
            Self::Dynamic { rank, .. } | Self::CatchAll { rank, .. } => SegmentRank(*rank),
        }
    }
}

/// A parameter of a dynamic segment and the type its value is handed over as.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Parameter {
    pub name: String,
    pub kind: ParamKind,
}

/// One directory of the route tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteNode {
    /// The directory relative to the routes directory, `/`-separated; empty
    /// for the root. It identifies the node in plans and in the module map.
    pub directory: String,
    pub segment: Segment,
    /// Convention files, by kind, as paths relative to the routes directory.
    pub files: BTreeMap<FileKind, String>,
    /// Subdirectories that are not slots, most specific first.
    pub children: Vec<RouteNode>,
    /// `@name` subdirectories, by name.
    pub slots: BTreeMap<String, RouteNode>,
    /// Intercepting routes, such as `(.)photo`; only a slot holds them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub interceptors: Vec<Interceptor>,
}

/// A route that shows another URL inside a slot on client navigations from
/// the slot's layout, e.g. `@modal/(..)photo/[id]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interceptor {
    /// Where the intercepted URL starts, relative to the slot's layout.
    pub base: InterceptBase,
    /// The routes below the marker; its segment is the directory name
    /// without the marker.
    pub node: RouteNode,
}

/// The URL an intercepting route's own segments continue from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum InterceptBase {
    /// `(.)`: the URL of the slot's layout.
    Same,
    /// `(..)`, `(..)(..)`: that many URL segments above it.
    Up { levels: usize },
    /// `(...)`: the root.
    Root,
}

impl InterceptBase {
    /// The marker and the rest of a directory name, if it intercepts.
    fn parse(name: &str) -> Option<(Self, &str)> {
        if let Some(rest) = name.strip_prefix("(...)") {
            return Some((Self::Root, rest));
        }
        if let Some(rest) = name.strip_prefix("(.)") {
            return Some((Self::Same, rest));
        }
        let mut levels = 0;
        let mut rest = name;
        while let Some(after) = rest.strip_prefix("(..)") {
            levels += 1;
            rest = after;
        }
        (levels > 0).then_some((Self::Up { levels }, rest))
    }

    /// How many URL segments of the layout's URL `depth` the intercepted URL
    /// shares; `None` when it climbs above the root.
    pub fn length(self, depth: usize) -> Option<usize> {
        match self {
            Self::Same => Some(depth),
            Self::Up { levels } => depth.checked_sub(levels),
            Self::Root => Some(0),
        }
    }
}

impl RouteNode {
    pub fn file(&self, kind: FileKind) -> Option<&str> {
        self.files.get(&kind).map(String::as_str)
    }
}

/// The configured hosts: a tree's name, and the host names it answers. A tree
/// without names answers only requests Rust middleware assigns to it.
pub type Hosts = BTreeMap<String, Vec<String>>;

/// The name of the tree that answers hosts not configured.
pub const DEFAULT_TREE: &str = "default";

/// The routes for some hosts, or for all of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tree {
    /// The tree's directory: empty without configured hosts, otherwise a
    /// configured name or `default`.
    pub name: String,
    /// The host names it answers; empty for the default tree and for trees
    /// only middleware assigns.
    pub hosts: Vec<String>,
    pub root: RouteNode,
}

/// The route trees of an application.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub trees: Vec<Tree>,
}

impl Manifest {
    /// The tree answering hosts without a tree of their own, if any.
    pub fn fallback(&self) -> Option<&Tree> {
        self.trees
            .iter()
            .find(|tree| tree.name.is_empty() || tree.name == DEFAULT_TREE)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ManifestError {
    #[error("{directory:?}: {source}")]
    Segment {
        directory: String,
        #[source]
        source: PatternError,
    },
    #[error(
        "{directory:?}: an intercepting route must sit directly in a slot, such as @modal/{name}"
    )]
    InterceptOutsideSlot { directory: String, name: String },
    #[error("{directory:?}: {name:?} intercepts no URL; name one after the marker, as in (.)photo")]
    InterceptWithoutSegment { directory: String, name: String },
    #[error("{directory:?} climbs above the root of the URL")]
    InterceptAboveRoot { directory: String },
    #[error("{file:?} intercepts {path:?}, but no page answers that URL")]
    InterceptWithoutTarget { file: String, path: String },
    #[error("{directory:?} holds both {first:?} and {second:?}; keep one")]
    DuplicateFile {
        directory: String,
        first: String,
        second: String,
    },
    #[error("{file:?}: a {kind} file cannot be written in {extension:?}")]
    UnsupportedExtension {
        file: String,
        kind: &'static str,
        extension: String,
    },
    #[error(
        "{directory:?} has both a page and a route handler; a URL is answered by one or the other"
    )]
    PageAndRoute { directory: String },
    #[error("{directory:?}: a route handler cannot live inside the slot {slot:?}")]
    RouteInSlot { directory: String, slot: String },
    #[error("{directory:?} has parallel routes ({slots}) but no layout to place them in")]
    SlotsWithoutLayout { directory: String, slots: String },
    #[error(
        "{file:?} is outside the hosts' directories: with hosts configured, routes live in {trees}"
    )]
    OutsideHosts { file: String, trees: String },
    #[error("the host {name:?} is configured, but src/app/{name} holds no routes")]
    EmptyHost { name: String },
    #[error("{first:?} and {second:?} both answer {path:?}")]
    Ambiguous {
        path: String,
        first: String,
        second: String,
    },
    #[error("reading {path}: {message}")]
    Io { path: String, message: String },
}

/// Build the route trees from the files under `src/app`, given as
/// `/`-separated paths relative to it. With `hosts`, each file belongs to the
/// tree its first directory names.
pub fn discover<'a>(
    files: impl IntoIterator<Item = &'a str>,
    converters: &Converters,
    hosts: &Hosts,
) -> Result<Manifest, ManifestError> {
    let mut root = Draft::default();
    for file in files {
        let mut parts: Vec<&str> = file.split('/').filter(|part| !part.is_empty()).collect();
        let Some(name) = parts.pop() else {
            continue;
        };
        if parts.iter().any(|part| is_hidden(part)) || is_hidden(name) {
            continue;
        }
        let Some((base, extension)) = name.rsplit_once('.') else {
            continue;
        };
        let Some(kind) = FileKind::from_base_name(base) else {
            continue;
        };
        let directory = parts.join("/");
        if !kind.accepts_extension(extension) {
            if matches!(extension, "rs" | "tsx" | "ts" | "jsx" | "js") {
                return Err(ManifestError::UnsupportedExtension {
                    file: file.to_owned(),
                    kind: kind.base_name(),
                    extension: extension.to_owned(),
                });
            }
            continue;
        }
        if !hosts.is_empty() {
            let inside = parts
                .first()
                .is_some_and(|tree| *tree == DEFAULT_TREE || hosts.contains_key(*tree));
            if !inside {
                let trees: Vec<String> = hosts
                    .keys()
                    .map(String::as_str)
                    .chain([DEFAULT_TREE])
                    .map(|tree| format!("src/app/{tree}"))
                    .collect();
                return Err(ManifestError::OutsideHosts {
                    file: file.to_owned(),
                    trees: trees.join(", "),
                });
            }
        }
        let mut draft = &mut root;
        for part in &parts {
            draft = draft.children.entry((*part).to_owned()).or_default();
        }
        if let Some(existing) = draft.files.get(&kind) {
            return Err(ManifestError::DuplicateFile {
                directory,
                first: existing.clone(),
                second: file.to_owned(),
            });
        }
        draft.files.insert(kind, file.to_owned());
    }

    let mut trees = Vec::new();
    if hosts.is_empty() {
        trees.push(Tree {
            name: String::new(),
            hosts: Vec::new(),
            root: build(String::new(), Segment::Root, root, converters)?,
        });
    } else {
        for (name, names) in hosts {
            let Some(draft) = root.children.remove(name) else {
                return Err(ManifestError::EmptyHost { name: name.clone() });
            };
            trees.push(Tree {
                name: name.clone(),
                hosts: names.clone(),
                root: build(name.clone(), Segment::Root, draft, converters)?,
            });
        }
        if let Some(draft) = root.children.remove(DEFAULT_TREE) {
            trees.push(Tree {
                name: DEFAULT_TREE.to_owned(),
                hosts: Vec::new(),
                root: build(DEFAULT_TREE.to_owned(), Segment::Root, draft, converters)?,
            });
        }
    }
    for tree in &trees {
        validate(&tree.root, None)?;
        check_ambiguity(&tree.root)?;
        let mut answered = Vec::new();
        collect_pages(&tree.root, &[], &mut answered);
        let answered: BTreeSet<String> = answered.into_iter().map(|(path, _)| path).collect();
        check_interceptors(&tree.root, &[], &answered)?;
    }
    Ok(Manifest { trees })
}

/// Discover the route tree from a directory on disk.
pub fn discover_directory(
    directory: &Path,
    converters: &Converters,
    hosts: &Hosts,
) -> Result<Manifest, ManifestError> {
    let mut files = Vec::new();
    collect(directory, directory, &mut files)?;
    files.sort();
    discover(files.iter().map(String::as_str), converters, hosts)
}

fn collect(root: &Path, directory: &Path, files: &mut Vec<String>) -> Result<(), ManifestError> {
    let failed = |path: &Path, error: std::io::Error| ManifestError::Io {
        path: path.display().to_string(),
        message: error.to_string(),
    };
    let entries = std::fs::read_dir(directory).map_err(|error| failed(directory, error))?;
    for entry in entries {
        let entry = entry.map_err(|error| failed(directory, error))?;
        let path: PathBuf = entry.path();
        let kind = entry.file_type().map_err(|error| failed(&path, error))?;
        if kind.is_dir() {
            collect(root, &path, files)?;
        } else if kind.is_file()
            && let Ok(relative) = path.strip_prefix(root)
        {
            let parts: Vec<String> = relative
                .components()
                .map(|component| component.as_os_str().to_string_lossy().into_owned())
                .collect();
            files.push(parts.join("/"));
        }
    }
    Ok(())
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('_') || name.starts_with('.') || name == "node_modules"
}

#[derive(Default)]
struct Draft {
    files: BTreeMap<FileKind, String>,
    children: BTreeMap<String, Draft>,
}

fn build(
    directory: String,
    segment: Segment,
    draft: Draft,
    converters: &Converters,
) -> Result<RouteNode, ManifestError> {
    let mut children = Vec::new();
    let mut slots = BTreeMap::new();
    let mut interceptors = Vec::new();
    for (name, child) in draft.children {
        let child_directory = if directory.is_empty() {
            name.clone()
        } else {
            format!("{directory}/{name}")
        };
        if let Some((base, target)) = InterceptBase::parse(&name) {
            if !matches!(segment, Segment::Slot { .. }) {
                return Err(ManifestError::InterceptOutsideSlot {
                    directory: child_directory,
                    name,
                });
            }
            let target_segment = if target.is_empty() {
                None
            } else {
                Some(classify(&child_directory, target, converters)?)
            };
            let Some(
                target_segment @ (Segment::Static { .. }
                | Segment::Dynamic { .. }
                | Segment::CatchAll { .. }),
            ) = target_segment
            else {
                return Err(ManifestError::InterceptWithoutSegment {
                    directory: child_directory,
                    name,
                });
            };
            let node = build(child_directory, target_segment, child, converters)?;
            interceptors.push(Interceptor { base, node });
            continue;
        }
        let child_segment = classify(&child_directory, &name, converters)?;
        let node = build(child_directory, child_segment.clone(), child, converters)?;
        match child_segment {
            Segment::Slot { name } => {
                slots.insert(name, node);
            }
            _ => children.push(node),
        }
    }
    // Stable, so siblings of equal rank keep their (alphabetical) order.
    children.sort_by_key(|child| child.segment.rank());
    Ok(RouteNode {
        directory,
        segment,
        files: draft.files,
        children,
        slots,
        interceptors,
    })
}

fn classify(
    directory: &str,
    name: &str,
    converters: &Converters,
) -> Result<Segment, ManifestError> {
    if let Some(group) = name
        .strip_prefix('(')
        .and_then(|rest| rest.strip_suffix(')'))
    {
        return Ok(Segment::Group {
            name: group.to_owned(),
        });
    }
    if let Some(slot) = name.strip_prefix('@') {
        return Ok(Segment::Slot {
            name: slot.to_owned(),
        });
    }
    if !name.contains('[') && !name.contains(']') {
        return Ok(Segment::Static {
            text: name.to_owned(),
        });
    }

    let parsed =
        parse(&format!("/{name}"), converters).map_err(|source| ManifestError::Segment {
            directory: directory.to_owned(),
            source,
        })?;
    let rank = parsed.ranks.first().map_or(0, |rank| rank.0);
    let text = parsed.matcher_path.trim_start_matches('/');
    let mut expression = String::from("^");
    let mut rest = text;
    let mut names = Vec::new();
    while let Some(open) = rest.find('<') {
        expression.push_str(&regex::escape(rest.get(..open).unwrap_or("")));
        let after = rest.get(open + 1..).unwrap_or("");
        let close = after.find('>').unwrap_or(after.len());
        let parameter_name = after.get(..close).unwrap_or("");
        let pattern = parsed
            .parameters
            .iter()
            .find(|parameter| parameter.name == parameter_name)
            .map_or(".+", |parameter| parameter.pattern.as_str());
        expression.push_str(&format!("(?P<{parameter_name}>{pattern})"));
        names.push(parameter_name.to_owned());
        rest = after.get(close + 1..).unwrap_or("");
    }
    expression.push_str(&regex::escape(rest));
    expression.push('$');

    let greedy = parsed.parameters.iter().any(|parameter| parameter.greedy);
    if greedy {
        return Ok(Segment::CatchAll {
            expression,
            parameter: names.into_iter().next().unwrap_or_default(),
            optional: parsed.without_optional_tail.is_some(),
            rank,
        });
    }
    let parameters = names
        .into_iter()
        .zip(
            parsed
                .kinds
                .iter()
                .copied()
                .chain(std::iter::repeat(ParamKind::Text)),
        )
        .map(|(name, kind)| Parameter { name, kind })
        .collect();
    Ok(Segment::Dynamic {
        expression,
        parameters,
        rank,
    })
}

/// Rules that hold for the tree as a whole.
fn validate(node: &RouteNode, slot: Option<&str>) -> Result<(), ManifestError> {
    if node.files.contains_key(&FileKind::Page) && node.files.contains_key(&FileKind::Route) {
        return Err(ManifestError::PageAndRoute {
            directory: node.directory.clone(),
        });
    }
    if let Some(slot) = slot
        && node.files.contains_key(&FileKind::Route)
    {
        return Err(ManifestError::RouteInSlot {
            directory: node.directory.clone(),
            slot: slot.to_owned(),
        });
    }
    if !node.slots.is_empty() && !node.files.contains_key(&FileKind::Layout) {
        let names: Vec<String> = node.slots.keys().map(|name| format!("@{name}")).collect();
        return Err(ManifestError::SlotsWithoutLayout {
            directory: node.directory.clone(),
            slots: names.join(", "),
        });
    }
    for child in &node.children {
        validate(child, slot)?;
    }
    for (name, child) in &node.slots {
        validate(child, Some(name))?;
        for interceptor in &child.interceptors {
            validate(&interceptor.node, Some(name))?;
        }
    }
    Ok(())
}

/// What a segment adds to a URL's shape; nothing for the root, groups and slots.
fn segment_shape(segment: &Segment) -> Option<String> {
    match segment {
        Segment::Root | Segment::Group { .. } | Segment::Slot { .. } => None,
        Segment::Static { text } => Some(text.clone()),
        Segment::Dynamic { expression, .. } | Segment::CatchAll { expression, .. } => {
            Some(shape_of(expression))
        }
    }
}

fn path_of(shape: &[String]) -> String {
    format!("/{}", shape.join("/"))
}

/// The shape of every URL a page answers below `node`, in `children` or in
/// slots, with its file.
fn collect_pages(node: &RouteNode, above: &[String], pages: &mut Vec<(String, String)>) {
    let shape: Vec<String> = above
        .iter()
        .cloned()
        .chain(segment_shape(&node.segment))
        .collect();
    if let Some(file) = node.file(FileKind::Page) {
        pages.push((path_of(&shape), file.to_owned()));
    }
    for child in node.children.iter().chain(node.slots.values()) {
        collect_pages(child, &shape, pages);
    }
}

/// Every page of an intercepting route must stand in for a page the URL
/// leads to without interception, which a full load or a reload shows.
fn check_interceptors(
    node: &RouteNode,
    above: &[String],
    answered: &BTreeSet<String>,
) -> Result<(), ManifestError> {
    let shape: Vec<String> = above
        .iter()
        .cloned()
        .chain(segment_shape(&node.segment))
        .collect();
    for interceptor in &node.interceptors {
        let length = interceptor.base.length(shape.len()).ok_or_else(|| {
            ManifestError::InterceptAboveRoot {
                directory: interceptor.node.directory.clone(),
            }
        })?;
        let mut pages = Vec::new();
        collect_pages(
            &interceptor.node,
            shape.get(..length).unwrap_or_default(),
            &mut pages,
        );
        if let Some((path, file)) = pages.into_iter().find(|(path, _)| !answered.contains(path)) {
            return Err(ManifestError::InterceptWithoutTarget { file, path });
        }
    }
    for child in node.children.iter().chain(node.slots.values()) {
        check_interceptors(child, &shape, answered)?;
    }
    Ok(())
}

/// A host name as requests carry it: lowercase, without a port.
pub fn is_host_name(host: &str) -> bool {
    !host.is_empty()
        && host.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|character| {
                    character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
                })
        })
}

/// Two leaves (pages or route handlers) that answer the same URL from the
/// same place in the tree cannot be told apart, e.g. `(a)/about/page.tsx` and
/// `(b)/about/page.tsx`. Slots are their own places: a slot page and a
/// children page for the same URL are parallel by design.
fn check_ambiguity(node: &RouteNode) -> Result<(), ManifestError> {
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    collect_leaves(node, String::new(), &mut seen)?;
    for child in &node.children {
        check_slots(child)?;
    }
    for slot in node.slots.values() {
        check_ambiguity(slot)?;
    }
    Ok(())
}

fn check_slots(node: &RouteNode) -> Result<(), ManifestError> {
    for slot in node.slots.values() {
        check_ambiguity(slot)?;
    }
    for child in &node.children {
        check_slots(child)?;
    }
    Ok(())
}

fn collect_leaves(
    node: &RouteNode,
    shape: String,
    seen: &mut BTreeMap<String, String>,
) -> Result<(), ManifestError> {
    for kind in [FileKind::Page, FileKind::Route] {
        if let Some(file) = node.file(kind) {
            let path = if shape.is_empty() {
                "/".to_owned()
            } else {
                shape.clone()
            };
            if let Some(first) = seen.insert(path.clone(), file.to_owned()) {
                return Err(ManifestError::Ambiguous {
                    path,
                    first,
                    second: file.to_owned(),
                });
            }
        }
    }
    for child in &node.children {
        let child_shape = match &child.segment {
            Segment::Group { .. } | Segment::Root | Segment::Slot { .. } => shape.clone(),
            Segment::Static { text } => format!("{shape}/{text}"),
            Segment::Dynamic { expression, .. } | Segment::CatchAll { expression, .. } => {
                format!("{shape}/{}", shape_of(expression))
            }
        };
        collect_leaves(child, child_shape, seen)?;
    }
    Ok(())
}

/// An expression without its group names, so `[id:int]` and `[n:int]` have
/// the same shape.
fn shape_of(expression: &str) -> String {
    let mut shape = String::new();
    let mut rest = expression;
    while let Some(start) = rest.find("(?P<") {
        shape.push_str(rest.get(..start).unwrap_or(""));
        shape.push('(');
        let after = rest.get(start + 4..).unwrap_or("");
        rest = after
            .get(after.find('>').map_or(0, |close| close + 1)..)
            .unwrap_or("");
    }
    shape.push_str(rest);
    shape
}
