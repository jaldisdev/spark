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

//! Spark's route syntax and its converters.
//!
//! A path segment is fixed text, a parameter, or both:
//!
//! - `[id]` — any text up to the next `/` (the `str` converter)
//! - `[id:int]`, also written `[id=int]` where `:` cannot appear in a file name
//! - `[language:lang].json` — a parameter inside a segment
//! - `[...rest]` / `[...rest:path]` — everything that follows, at least one segment
//! - `[[...rest]]` — everything that follows, possibly nothing
//!
//! Parsing produces the matcher's `<name>` form with a [`ParameterSpec`] per
//! parameter, plus a rank per segment so that siblings can be ordered from the
//! most to the least specific.

use std::collections::HashMap;

use crate::route::ParameterSpec;

/// What a converter accepts and how specific it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Converter {
    /// An expression the parameter's text must match in full.
    pub pattern: String,
    /// What the matched text is handed to the application as.
    pub kind: ParamKind,
    /// Whether the parameter may span `/`.
    pub greedy: bool,
    /// Lower is more specific. Fixed text is 0; siblings with equal ranks at
    /// the same position cannot be ordered and are reported as a conflict.
    pub rank: u8,
}

impl Converter {
    pub fn new(pattern: impl Into<String>, rank: u8) -> Self {
        Self {
            pattern: pattern.into(),
            kind: ParamKind::Text,
            greedy: false,
            rank,
        }
    }

    /// A converter whose values are handed over as numbers.
    pub fn integer(pattern: impl Into<String>, rank: u8) -> Self {
        Self {
            kind: ParamKind::Integer,
            ..Self::new(pattern, rank)
        }
    }
}

/// The type a parameter's value has in the application.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ParamKind {
    Text,
    /// A whole number. Converters of this kind must not match more than 15
    /// digits, so every value is exact as a JavaScript number.
    Integer,
}

/// Rank of a segment made only of fixed text.
pub const STATIC_RANK: u8 = 0;
/// Rank of a segment that mixes fixed text with parameters, which is more
/// specific than a bare parameter.
const MIXED_RANK_DISCOUNT: u8 = 5;

/// The converters a route may name, built-in ones included.
#[derive(Debug, Clone)]
pub struct Converters(HashMap<String, Converter>);

impl Default for Converters {
    fn default() -> Self {
        let mut converters = HashMap::new();
        // Fifteen digits stay below 2^53, the largest exact JavaScript integer.
        converters.insert("int".to_owned(), Converter::integer("[0-9]{1,15}", 10));
        converters.insert(
            "uuid".to_owned(),
            Converter::new(
                "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
                10,
            ),
        );
        converters.insert("slug".to_owned(), Converter::new("[-a-zA-Z0-9_]+", 40));
        converters.insert("str".to_owned(), Converter::new("[^/]+", 50));
        converters.insert(
            "path".to_owned(),
            Converter {
                pattern: ".+".to_owned(),
                kind: ParamKind::Text,
                greedy: true,
                rank: 90,
            },
        );
        Self(converters)
    }
}

impl Converters {
    /// Add or replace a converter. Names are what routes write after `:`.
    pub fn insert(&mut self, name: impl Into<String>, converter: Converter) {
        self.0.insert(name.into(), converter);
    }

    pub fn get(&self, name: &str) -> Option<&Converter> {
        self.0.get(name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PatternError {
    #[error("route {path:?} must start with '/'")]
    NotAbsolute { path: String },
    #[error("route {path:?}: '[' at position {position} is never closed")]
    Unclosed { path: String, position: usize },
    #[error("route {path:?}: ']' at position {position} has no opening '['")]
    Unopened { path: String, position: usize },
    #[error("route {path:?}: parameter {name:?} names the unknown converter {converter:?}")]
    UnknownConverter {
        path: String,
        name: String,
        converter: String,
    },
    #[error("route {path:?}: {name:?} is not a usable parameter name")]
    InvalidName { path: String, name: String },
    #[error("route {path:?}: a catch-all must be the whole of the last segment")]
    CatchAllNotLast { path: String },
    #[error(
        "route {path:?}: {segment:?} belongs to file routing and cannot appear in a URL pattern"
    )]
    FileRoutingSegment { path: String, segment: String },
}

/// How a parsed segment compares to its siblings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SegmentRank(pub u8);

/// A route path in Spark's syntax, ready for the matcher.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedPattern {
    /// The path in the matcher's syntax, `<name>` per parameter.
    pub matcher_path: String,
    pub parameters: Vec<ParameterSpec>,
    /// For `[[...rest]]`: the same route without its last segment, which must
    /// match as well.
    pub without_optional_tail: Option<String>,
    /// One rank per segment, for ordering siblings.
    pub ranks: Vec<SegmentRank>,
    /// The kind of each parameter, in the order of `parameters`.
    pub kinds: Vec<ParamKind>,
    /// The path with every parameter replaced by its expression: two routes
    /// with the same shape match exactly the same paths.
    pub shape: String,
}

pub fn parse(path: &str, converters: &Converters) -> Result<ParsedPattern, PatternError> {
    if !path.starts_with('/') {
        return Err(PatternError::NotAbsolute {
            path: path.to_owned(),
        });
    }
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    let last = segments.len().saturating_sub(1);

    let mut matcher_path = String::new();
    let mut parameters = Vec::new();
    let mut ranks = Vec::new();
    let mut without_optional_tail = None;
    let mut kinds = Vec::new();
    let mut shape = String::new();
    let mut offset = 1;

    for (index, segment) in segments.iter().enumerate() {
        if (segment.starts_with('(') && segment.ends_with(')')) || segment.starts_with('@') {
            return Err(PatternError::FileRoutingSegment {
                path: path.to_owned(),
                segment: (*segment).to_owned(),
            });
        }
        if let Some(inner) = segment
            .strip_prefix("[[...")
            .and_then(|rest| rest.strip_suffix("]]"))
        {
            if index != last {
                return Err(PatternError::CatchAllNotLast {
                    path: path.to_owned(),
                });
            }
            let parameter = catch_all(path, inner, converters)?;
            without_optional_tail = Some(if matcher_path.is_empty() {
                "/".to_owned()
            } else {
                matcher_path.clone()
            });
            matcher_path.push_str(&format!("/<{}>", parameter.name));
            shape.push_str(&format!("/[[{}]]", parameter.pattern));
            kinds.push(ParamKind::Text);
            ranks.push(SegmentRank(
                converters
                    .get("path")
                    .map_or(u8::MAX, |path| path.rank)
                    .saturating_add(5),
            ));
            parameters.push(parameter);
            continue;
        }

        let parsed = parse_segment(path, segment, offset, converters, index == last)?;
        matcher_path.push('/');
        matcher_path.push_str(&parsed.text);
        shape.push('/');
        shape.push_str(&parsed.shape);
        ranks.push(parsed.rank);
        parameters.extend(parsed.parameters);
        kinds.extend(parsed.kinds);
        offset += segment.len() + 1;
    }

    if matcher_path.is_empty() {
        matcher_path.push('/');
    }
    Ok(ParsedPattern {
        matcher_path,
        parameters,
        without_optional_tail,
        ranks,
        kinds,
        shape,
    })
}

struct ParsedSegment {
    text: String,
    shape: String,
    kinds: Vec<ParamKind>,
    parameters: Vec<ParameterSpec>,
    rank: SegmentRank,
}

fn parse_segment(
    path: &str,
    segment: &str,
    offset: usize,
    converters: &Converters,
    is_last: bool,
) -> Result<ParsedSegment, PatternError> {
    let mut text = String::new();
    let mut shape = String::new();
    let mut parameters = Vec::new();
    let mut kinds = Vec::new();
    let mut has_text = false;
    let mut rank = STATIC_RANK;
    let mut rest = segment;
    let mut position = offset;

    while !rest.is_empty() {
        match (rest.find('['), rest.find(']')) {
            (None, Some(close)) => {
                return Err(PatternError::Unopened {
                    path: path.to_owned(),
                    position: position + close,
                });
            }
            (Some(open), Some(close)) if close < open => {
                return Err(PatternError::Unopened {
                    path: path.to_owned(),
                    position: position + close,
                });
            }
            (Some(open), _) => {
                let close = rest.get(open..).and_then(|after| after.find(']')).ok_or(
                    PatternError::Unclosed {
                        path: path.to_owned(),
                        position: position + open,
                    },
                )? + open;
                let literal = rest.get(..open).unwrap_or("");
                has_text |= !literal.is_empty();
                text.push_str(literal);
                shape.push_str(literal);
                let inner = rest.get(open + 1..close).unwrap_or("");

                let parameter = if let Some(catch_all_inner) = inner.strip_prefix("...") {
                    if !is_last || open != 0 || close + 1 != rest.len() {
                        return Err(PatternError::CatchAllNotLast {
                            path: path.to_owned(),
                        });
                    }
                    kinds.push(ParamKind::Text);
                    catch_all(path, catch_all_inner, converters)?
                } else {
                    let (name, converter_name) = split_parameter(inner);
                    let converter =
                        lookup(path, name, converter_name.unwrap_or("str"), converters)?;
                    let mut spec = ParameterSpec::new(name, &converter.pattern);
                    if converter.greedy {
                        spec = spec.greedy();
                    }
                    rank = rank.max(converter.rank);
                    kinds.push(converter.kind);
                    spec
                };
                if parameter.greedy {
                    rank = rank.max(
                        converters
                            .get("path")
                            .map_or(u8::MAX, |path_converter| path_converter.rank),
                    );
                }
                text.push_str(&format!("<{}>", parameter.name));
                shape.push_str(&format!(
                    "[{}{}]",
                    if parameter.greedy { "..." } else { "" },
                    parameter.pattern
                ));
                parameters.push(parameter);
                position += close + 1;
                rest = rest.get(close + 1..).unwrap_or("");
            }
            (None, None) => {
                has_text = true;
                text.push_str(rest);
                shape.push_str(rest);
                rest = "";
            }
        }
    }

    if has_text && !parameters.is_empty() {
        rank = rank.saturating_sub(MIXED_RANK_DISCOUNT).max(1);
    }
    Ok(ParsedSegment {
        text,
        shape,
        kinds,
        parameters,
        rank: SegmentRank(rank),
    })
}

/// Two routes that match exactly the same paths.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("routes {first:?} and {second:?} match the same paths and cannot be told apart")]
pub struct Conflict {
    pub first: String,
    pub second: String,
}

/// The order to try routes in: the most specific first, comparing segment by
/// segment. Routes sharing a shape are a conflict, since no request could
/// ever pick between them.
///
/// Each entry is the text a route was written as (for messages), its parsed
/// pattern, and the methods it answers; no methods means every method. Two
/// routes of the same shape coexist only when their methods do not overlap.
pub fn order(routes: &[OrderedRoute<'_>]) -> Result<Vec<usize>, Conflict> {
    let mut seen: HashMap<&str, Vec<&OrderedRoute<'_>>> = HashMap::new();
    for route in routes {
        let same_shape = seen.entry(&route.pattern.shape).or_default();
        if let Some(clash) = same_shape
            .iter()
            .find(|earlier| methods_overlap(earlier.methods, route.methods))
        {
            return Err(Conflict {
                first: clash.written.to_owned(),
                second: route.written.to_owned(),
            });
        }
        same_shape.push(route);
    }
    let mut indices: Vec<usize> = (0..routes.len()).collect();
    indices.sort_by(|left, right| {
        let ranks = |index: &usize| {
            routes
                .get(*index)
                .map(|route| route.pattern.ranks.as_slice())
        };
        ranks(left).cmp(&ranks(right))
    });
    Ok(indices)
}

/// One route as [`order`] sees it.
#[derive(Debug, Clone, Copy)]
pub struct OrderedRoute<'a> {
    pub written: &'a str,
    pub pattern: &'a ParsedPattern,
    pub methods: &'a [String],
}

fn methods_overlap(first: &[String], second: &[String]) -> bool {
    first.is_empty()
        || second.is_empty()
        || first.iter().any(|method| {
            second
                .iter()
                .any(|other| other.eq_ignore_ascii_case(method))
        })
}

fn split_parameter(inner: &str) -> (&str, Option<&str>) {
    match inner.split_once([':', '=']) {
        Some((name, converter)) => (name, Some(converter)),
        None => (inner, None),
    }
}

fn catch_all(
    path: &str,
    inner: &str,
    converters: &Converters,
) -> Result<ParameterSpec, PatternError> {
    let (name, converter_name) = split_parameter(inner);
    let converter = lookup(path, name, converter_name.unwrap_or("path"), converters)?;
    Ok(ParameterSpec::new(name, &converter.pattern).greedy())
}

fn lookup<'a>(
    path: &str,
    name: &str,
    converter: &str,
    converters: &'a Converters,
) -> Result<&'a Converter, PatternError> {
    let valid = name
        .chars()
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_');
    if !valid {
        return Err(PatternError::InvalidName {
            path: path.to_owned(),
            name: name.to_owned(),
        });
    }
    converters
        .get(converter)
        .ok_or_else(|| PatternError::UnknownConverter {
            path: path.to_owned(),
            name: name.to_owned(),
            converter: converter.to_owned(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::matcher::{RouteMatch, RouteTable};
    use crate::route::RouteDefinition;

    fn parsed(path: &str) -> ParsedPattern {
        parse(path, &Converters::default()).expect("a valid pattern")
    }

    fn table(paths: &[&str]) -> RouteTable {
        let converters = Converters::default();
        let mut table = RouteTable::new();
        for (id, path) in paths.iter().enumerate() {
            let pattern = parse(path, &converters).expect("a valid pattern");
            let id = u64::try_from(id).expect("small");
            table
                .insert(
                    RouteDefinition::new(id, &pattern.matcher_path, ["GET".to_owned()])
                        .with_parameters(pattern.parameters.clone()),
                )
                .expect("insertable");
            if let Some(shorter) = &pattern.without_optional_tail {
                table
                    .insert(RouteDefinition::new(id, shorter, ["GET".to_owned()]))
                    .expect("insertable");
            }
        }
        table
    }

    fn found(table: &RouteTable, path: &str) -> Option<(u64, Vec<(String, String)>)> {
        match table.find("GET", path) {
            RouteMatch::Found {
                route_id,
                parameters,
            } => Some((route_id, parameters)),
            _ => None,
        }
    }

    fn pairs(values: &[(&str, &str)]) -> Vec<(String, String)> {
        values
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    #[test]
    fn parameters_become_matcher_placeholders() {
        let pattern = parsed("/users/[id:int]/posts/[slug]");
        assert_eq!(pattern.matcher_path, "/users/<id>/posts/<slug>");
        assert_eq!(
            pattern.parameters,
            vec![
                ParameterSpec::new("id", "[0-9]{1,15}"),
                ParameterSpec::new("slug", "[^/]+"),
            ]
        );
        assert_eq!(
            pattern.ranks,
            vec![
                SegmentRank(0),
                SegmentRank(10),
                SegmentRank(0),
                SegmentRank(50)
            ]
        );
    }

    #[test]
    fn the_equals_spelling_is_the_same_as_the_colon() {
        assert_eq!(parsed("/[id=int]"), parsed("/[id:int]"));
    }

    #[test]
    fn a_parameter_inside_a_segment_ranks_above_a_bare_one() {
        let pattern = parsed("/assets/localization/[language:slug].json");
        assert_eq!(pattern.matcher_path, "/assets/localization/<language>.json");
        assert!(pattern.ranks[2] < parsed("/[language:slug]").ranks[0]);
    }

    #[test]
    fn typed_siblings_match_by_what_their_text_looks_like() {
        let table = table(&["/things/[id:int]", "/things/[name:slug]"]);
        assert_eq!(
            found(&table, "/things/42"),
            Some((0, pairs(&[("id", "42")])))
        );
        assert_eq!(
            found(&table, "/things/blue-box"),
            Some((1, pairs(&[("name", "blue-box")])))
        );
        assert_eq!(found(&table, "/things/not%20a%20slug"), None);
    }

    #[test]
    fn catch_alls_take_the_rest_of_the_path() {
        let table = table(&["/docs/[...rest]", "/files/[[...path]]"]);
        assert_eq!(
            found(&table, "/docs/a/b/c"),
            Some((0, pairs(&[("rest", "a/b/c")])))
        );
        assert_eq!(
            found(&table, "/docs"),
            None,
            "a catch-all needs at least one segment"
        );
        assert_eq!(found(&table, "/files"), Some((1, Vec::new())));
        assert_eq!(
            found(&table, "/files/x/y"),
            Some((1, pairs(&[("path", "x/y")])))
        );
    }

    #[test]
    fn mistakes_are_reported() {
        let converters = Converters::default();
        assert!(matches!(
            parse("users", &converters),
            Err(PatternError::NotAbsolute { .. })
        ));
        assert!(matches!(
            parse("/[id", &converters),
            Err(PatternError::Unclosed { .. })
        ));
        assert!(matches!(
            parse("/id]", &converters),
            Err(PatternError::Unopened { .. })
        ));
        assert!(matches!(
            parse("/[id:hex]", &converters),
            Err(PatternError::UnknownConverter { .. })
        ));
        assert!(matches!(
            parse("/[1d]", &converters),
            Err(PatternError::InvalidName { .. })
        ));
        assert!(matches!(
            parse("/[...rest]/more", &converters),
            Err(PatternError::CatchAllNotLast { .. })
        ));
        assert!(matches!(
            parse("/(admin)/x", &converters),
            Err(PatternError::FileRoutingSegment { .. })
        ));
        assert!(matches!(
            parse("/@modal/x", &converters),
            Err(PatternError::FileRoutingSegment { .. })
        ));
    }

    #[test]
    fn routes_are_ordered_from_the_most_specific() {
        let written = [
            "/[name]",
            "/[...rest]",
            "/about",
            "/[id:int]",
            "/[slug:slug]",
            "/[file].json",
        ];
        let patterns: Vec<ParsedPattern> = written.iter().map(|path| parsed(path)).collect();
        let routes: Vec<OrderedRoute<'_>> = written
            .iter()
            .zip(&patterns)
            .map(|(written, pattern)| OrderedRoute {
                written,
                pattern,
                methods: &[],
            })
            .collect();
        let ordered: Vec<&str> = order(&routes)
            .expect("no conflicts")
            .into_iter()
            .map(|index| written[index])
            .collect();
        assert_eq!(
            ordered,
            [
                "/about",
                "/[id:int]",
                "/[slug:slug]",
                "/[file].json",
                "/[name]",
                "/[...rest]"
            ]
        );
    }

    #[test]
    fn routes_that_cannot_be_told_apart_conflict() {
        let first = parsed("/users/[id:int]");
        let second = parsed("/users/[number=int]");
        let get = ["GET".to_owned()];
        let post = ["POST".to_owned()];
        let route = |written, pattern, methods| OrderedRoute {
            written,
            pattern,
            methods,
        };
        assert_eq!(
            order(&[
                route("/users/[id:int]", &first, &get[..]),
                route("/users/[number=int]", &second, &get[..])
            ]),
            Err(Conflict {
                first: "/users/[id:int]".to_owned(),
                second: "/users/[number=int]".to_owned(),
            })
        );
        let text = parsed("/[file].json");
        let other = parsed("/[file].txt");
        assert!(
            order(&[route("a", &text, &[]), route("b", &other, &[])]).is_ok(),
            "different text tells them apart"
        );
        assert!(
            order(&[
                route("get", &first, &get[..]),
                route("post", &second, &post[..])
            ])
            .is_ok(),
            "different methods tell them apart"
        );
        assert!(order(&[route("any", &first, &[]), route("post", &second, &post[..])]).is_err());
    }

    #[test]
    fn custom_converters_take_part() {
        let mut converters = Converters::default();
        converters.insert("hex", Converter::new("[0-9a-f]+", 20));
        let pattern = parse("/colors/[value:hex]", &converters).expect("valid");
        assert_eq!(
            pattern.parameters,
            vec![ParameterSpec::new("value", "[0-9a-f]+")]
        );
        assert_eq!(pattern.ranks[1], SegmentRank(20));
    }
}
