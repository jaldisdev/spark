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

//! URL pattern matching for Spark's routes.
//!
//! Patterns are made of fixed text and typed parameters (`<int:id>`,
//! `<slug:name>`, `<path:rest>`), compiled into a segment tree that is walked
//! with backtracking.

pub mod manifest;
pub mod matcher;
pub mod pattern;
pub mod resolve;
pub mod route;

pub use matcher::{RouteMatch, RouteTable, RouterError};
pub use pattern::{
    Conflict, Converter, Converters, OrderedRoute, ParsedPattern, PatternError, SegmentRank, order,
    parse,
};
pub use route::{ParameterSpec, RouteDefinition, RouteError};
