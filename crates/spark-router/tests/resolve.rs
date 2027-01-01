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

#![allow(clippy::expect_used, clippy::panic)]

use spark_router::Converters;
use spark_router::manifest::{FileKind, Hosts, ManifestError, discover};
use spark_router::resolve::{Leaf, ParamValue, Plan, PlanNode, PlanSlot, Resolver};

/// A tree shaped like an application with a console beside its main view.
const APPLICATION: &[&str] = &[
    "layout.tsx",
    "page.tsx",
    "not-found.tsx",
    "about/page.tsx",
    "(marketing)/layout.tsx",
    "(marketing)/[slug]/page.tsx",
    "(app)/layout.tsx",
    "(app)/@modal/default.tsx",
    "(app)/@modal/account/[pane]/page.tsx",
    "(app)/@modal/settings/page.tsx",
    "(app)/@perspective/default.tsx",
    "(app)/@perspective/s/[session]/page.tsx",
    "(app)/(workspace)/layout.tsx",
    "(app)/(workspace)/default.tsx",
    "(app)/(workspace)/middleware.ts",
    "(app)/(workspace)/brands/page.tsx",
    "(app)/(workspace)/brands/[brand:slug]/page.tsx",
    "(app)/(workspace)/brands/brand-card.tsx",
    "(app)/(workspace)/@console/default.tsx",
    "(app)/(workspace)/@console/cockpit/[pane]/page.tsx",
    "(app)/(workspace)/@console/cockpit/automation/[workflow]/page.tsx",
    "api/things/[id:int]/route.ts",
    "api/things/[name:slug]/route.rs",
    "docs/[[...path]]/page.tsx",
    "_components/button.tsx",
    ".cache/page.tsx",
];

fn resolver(files: &[&str]) -> Resolver {
    let manifest = discover(files.iter().copied(), &Converters::default(), &Hosts::new())
        .expect("a valid tree");
    Resolver::new(&manifest).expect("compiles")
}

/// One line per level: `directory` for a match, `directory!` for a page or
/// handler, `slot=default:<file>` / `slot=none` for unmatched slots.
fn outline(plan: &Plan) -> String {
    fn walk(node: &PlanNode, lines: &mut Vec<String>, label: &str) {
        let marker = if node.leaf.is_some() { "!" } else { "" };
        lines.push(format!(
            "{label}{}{marker}",
            if node.directory.is_empty() {
                "/"
            } else {
                &node.directory
            }
        ));
        if let Some(children) = &node.children {
            slot(children, lines, "children");
        }
        for (name, plan) in &node.slots {
            slot(plan, lines, name);
        }
    }
    fn slot(plan: &PlanSlot, lines: &mut Vec<String>, name: &str) {
        match plan {
            PlanSlot::Matched { node } => walk(node, lines, &format!("{name}=")),
            PlanSlot::Unmatched {
                default: Some(file),
            } => lines.push(format!("{name}=default:{file}")),
            PlanSlot::Unmatched { default: None } => lines.push(format!("{name}=none")),
        }
    }
    let mut lines = Vec::new();
    walk(&plan.root, &mut lines, "");
    lines.join("\n")
}

fn plan(resolver: &Resolver, path: &str) -> Plan {
    resolver
        .resolve(path)
        .unwrap_or_else(|| panic!("{path} must resolve"))
}

#[test]
fn fixed_text_beats_a_parameter_in_a_group() {
    let resolver = resolver(APPLICATION);
    assert_eq!(outline(&plan(&resolver, "/about")), "/\nchildren=about!");
    assert_eq!(
        outline(&plan(&resolver, "/pricing")),
        "/\nchildren=(marketing)\nchildren=(marketing)/[slug]!"
    );
    assert_eq!(
        plan(&resolver, "/pricing").params,
        vec![("slug".to_owned(), ParamValue::from("pricing"))]
    );
    assert_eq!(outline(&plan(&resolver, "/")), "/!");
}

#[test]
fn the_workspace_and_its_slots_resolve_together() {
    let resolver = resolver(APPLICATION);
    let brand = plan(&resolver, "/brands/acme");
    assert_eq!(brand.leaf, Leaf::Page);
    assert_eq!(
        brand.params,
        vec![("brand".to_owned(), ParamValue::from("acme"))]
    );
    assert_eq!(
        outline(&brand),
        "/\n\
         children=(app)\n\
         children=(app)/(workspace)\n\
         children=(app)/(workspace)/brands\n\
         children=(app)/(workspace)/brands/[brand:slug]!\n\
         console=default:(app)/(workspace)/@console/default.tsx\n\
         modal=default:(app)/@modal/default.tsx\n\
         perspective=default:(app)/@perspective/default.tsx"
    );
    assert!(brand.renders_on_full_load());
}

#[test]
fn a_console_url_keeps_the_workspace_in_children() {
    let resolver = resolver(APPLICATION);
    let cockpit = plan(&resolver, "/cockpit/automation/nightly");
    assert_eq!(
        cockpit.params,
        vec![("workflow".to_owned(), ParamValue::from("nightly"))]
    );
    assert_eq!(
        outline(&cockpit),
        "/\n\
         children=(app)\n\
         children=(app)/(workspace)\n\
         children=default:(app)/(workspace)/default.tsx\n\
         console=(app)/(workspace)/@console\n\
         children=(app)/(workspace)/@console/cockpit\n\
         children=(app)/(workspace)/@console/cockpit/automation\n\
         children=(app)/(workspace)/@console/cockpit/automation/[workflow]!\n\
         modal=default:(app)/@modal/default.tsx\n\
         perspective=default:(app)/@perspective/default.tsx"
    );
    assert!(cockpit.renders_on_full_load());
}

#[test]
fn a_modal_url_matches_only_in_its_slot() {
    let resolver = resolver(APPLICATION);
    let modal = plan(&resolver, "/account/security");
    assert_eq!(
        modal.params,
        vec![("pane".to_owned(), ParamValue::from("security"))]
    );
    assert_eq!(
        outline(&modal),
        "/\n\
         children=(app)\n\
         children=none\n\
         modal=(app)/@modal\n\
         children=(app)/@modal/account\n\
         children=(app)/@modal/account/[pane]!\n\
         perspective=default:(app)/@perspective/default.tsx"
    );
    // Without `(app)/default.tsx`, the modal can open over whatever children
    // shows during a client navigation, but a full load has nothing to show.
    assert!(!modal.renders_on_full_load());

    let mut with_default = APPLICATION.to_vec();
    with_default.push("(app)/default.tsx");
    let modal = plan(&self::resolver(&with_default), "/account/security");
    assert!(outline(&modal).contains("children=(app)\nchildren=default:(app)/default.tsx"));
    assert!(modal.renders_on_full_load());
}

#[test]
fn route_handlers_and_catch_alls_resolve() {
    let resolver = resolver(APPLICATION);
    let by_id = plan(&resolver, "/api/things/42");
    assert_eq!(by_id.leaf, Leaf::Route);
    assert_eq!(
        by_id.params,
        vec![("id".to_owned(), ParamValue::Integer(42))]
    );
    let by_name = plan(&resolver, "/api/things/blue-box");
    assert_eq!(by_name.leaf, Leaf::Route);
    assert_eq!(
        by_name.params,
        vec![("name".to_owned(), ParamValue::from("blue-box"))]
    );

    assert_eq!(plan(&resolver, "/docs").params, Vec::new());
    assert_eq!(
        plan(&resolver, "/docs/guide/caf%C3%A9").params,
        vec![(
            "path".to_owned(),
            ParamValue::List(vec!["guide".to_owned(), "café".to_owned()])
        )]
    );
    assert!(resolver.resolve("/nowhere/at/all").is_none());
    assert!(resolver.resolve("/_components/button").is_none());
}

#[test]
fn private_and_unrelated_files_stay_out_of_the_tree() {
    let manifest = discover(
        APPLICATION.iter().copied(),
        &Converters::default(),
        &Hosts::new(),
    )
    .expect("valid");
    let json = serde_json::to_string(&manifest).expect("serializes");
    assert!(!json.contains("_components"));
    assert!(!json.contains(".cache"));
    assert!(!json.contains("brand-card"));
    let workspace = manifest.trees[0]
        .root
        .children
        .iter()
        .find(|node| node.directory == "(app)")
        .and_then(|app| {
            app.children
                .iter()
                .find(|node| node.directory == "(app)/(workspace)")
        })
        .expect("the workspace group");
    assert_eq!(
        workspace.file(FileKind::Middleware),
        Some("(app)/(workspace)/middleware.ts")
    );
}

fn rejected(files: &[&str]) -> ManifestError {
    discover(files.iter().copied(), &Converters::default(), &Hosts::new())
        .expect_err("the tree must be rejected")
}

#[test]
fn trees_that_cannot_work_are_rejected() {
    assert!(matches!(
        rejected(&["(a)/about/page.tsx", "(b)/about/page.tsx"]),
        ManifestError::Ambiguous { .. }
    ));
    assert!(matches!(
        rejected(&["users/[id:int]/page.tsx", "users/[number=int]/page.tsx"]),
        ManifestError::Ambiguous { .. }
    ));
    assert!(matches!(
        rejected(&["x/page.tsx", "x/route.ts"]),
        ManifestError::PageAndRoute { .. }
    ));
    assert!(matches!(
        rejected(&["layout.tsx", "@modal/x/route.ts"]),
        ManifestError::RouteInSlot { .. }
    ));
    assert!(matches!(
        rejected(&["@modal/page.tsx"]),
        ManifestError::SlotsWithoutLayout { .. }
    ));
    assert!(matches!(
        rejected(&["page.tsx", "page.jsx"]),
        ManifestError::DuplicateFile { .. }
    ));
    assert!(matches!(
        rejected(&["layout.rs"]),
        ManifestError::UnsupportedExtension { .. }
    ));
    assert!(matches!(
        rejected(&["photo/page.tsx", "(.)photo/page.tsx"]),
        ManifestError::InterceptOutsideSlot { .. }
    ));
    assert!(matches!(
        rejected(&["layout.tsx", "@modal/(.)/page.tsx"]),
        ManifestError::InterceptWithoutSegment { .. }
    ));
    assert!(matches!(
        rejected(&["layout.tsx", "@modal/(..)photo/page.tsx", "photo/page.tsx"]),
        ManifestError::InterceptAboveRoot { .. }
    ));
    assert!(matches!(
        rejected(&["layout.tsx", "@modal/(.)photo/page.tsx"]),
        ManifestError::InterceptWithoutTarget { .. }
    ));
    assert!(matches!(
        rejected(&[
            "feed/layout.tsx",
            "feed/@modal/(.)photo/[id]/page.tsx",
            "photo/[id]/page.tsx",
        ]),
        ManifestError::InterceptWithoutTarget { .. }
    ));
    assert!(matches!(
        rejected(&["[id:hex]/page.tsx"]),
        ManifestError::Segment { .. }
    ));
}

#[test]
fn parallel_pages_for_one_url_are_allowed_across_slots() {
    let resolver = resolver(&[
        "layout.tsx",
        "settings/page.tsx",
        "@modal/settings/page.tsx",
        "@modal/default.tsx",
    ]);
    let settings = plan(&resolver, "/settings");
    assert_eq!(
        outline(&settings),
        "/\nchildren=settings!\nmodal=@modal\nchildren=@modal/settings!"
    );
}

#[test]
fn integers_beyond_fifteen_digits_are_not_integers() {
    let resolver = resolver(&["items/[id:int]/page.tsx", "items/[slug:slug]/page.tsx"]);
    assert_eq!(
        plan(&resolver, "/items/123456789012345").params,
        vec![("id".to_owned(), ParamValue::Integer(123_456_789_012_345))]
    );
    // Sixteen digits could lose precision as a JavaScript number, so the
    // integer route declines and the slug route takes it as text.
    assert_eq!(
        plan(&resolver, "/items/1234567890123456").params,
        vec![("slug".to_owned(), ParamValue::from("1234567890123456"))]
    );
}

#[test]
fn edge_cases_of_paths() {
    let resolver = resolver(APPLICATION);
    assert_eq!(
        outline(&plan(&resolver, "/about/")),
        "/\nchildren=about!",
        "a trailing slash is ignored"
    );
    assert_eq!(
        outline(&plan(&resolver, "//about")),
        "/\nchildren=about!",
        "empty segments are ignored"
    );
    assert!(
        resolver.resolve("/About").is_some(),
        "static text is case-sensitive, so /About is a slug"
    );
    assert_eq!(
        plan(&resolver, "/About").params,
        vec![("slug".to_owned(), ParamValue::from("About"))]
    );
    // An encoded slash stays inside its segment and is decoded in the value.
    assert_eq!(
        plan(&resolver, "/a%2Fb").params,
        vec![("slug".to_owned(), ParamValue::from("a/b"))]
    );
    // Converters see the raw segment, so `slug` refuses escapes.
    assert!(resolver.resolve("/brands/a%2Fb").is_none());
}

#[test]
fn each_level_sees_only_the_parameters_at_or_above_it() {
    let resolver = resolver(&[
        "layout.tsx",
        "shop/[shop:slug]/layout.tsx",
        "shop/[shop:slug]/items/[item:int]/page.tsx",
    ]);
    let plan = plan(&resolver, "/shop/corner/items/7");
    let mut levels = Vec::new();
    let mut node = &plan.root;
    loop {
        levels.push((node.directory.clone(), node.params.clone()));
        match &node.children {
            Some(PlanSlot::Matched { node: child }) => node = child,
            _ => break,
        }
    }
    let shop = ("shop".to_owned(), ParamValue::from("corner"));
    let item = ("item".to_owned(), ParamValue::Integer(7));
    assert_eq!(
        levels,
        vec![
            (String::new(), vec![]),
            ("shop".to_owned(), vec![]),
            ("shop/[shop:slug]".to_owned(), vec![shop.clone()]),
            ("shop/[shop:slug]/items".to_owned(), vec![shop.clone()]),
            (
                "shop/[shop:slug]/items/[item:int]".to_owned(),
                vec![shop.clone(), item.clone()]
            ),
        ]
    );
    assert_eq!(plan.params, vec![shop, item]);
}

fn leaf_file(plan: &Plan) -> String {
    fn walk(node: &PlanNode) -> Option<String> {
        if let Some(leaf) = node.leaf {
            let kind = match leaf {
                spark_router::resolve::Leaf::Page => FileKind::Page,
                spark_router::resolve::Leaf::Route => FileKind::Route,
            };
            return node.files.get(&kind).cloned();
        }
        match &node.children {
            Some(PlanSlot::Matched { node }) => walk(node),
            _ => None,
        }
    }
    walk(&plan.root).unwrap_or_default()
}

fn docs_hosts() -> Hosts {
    Hosts::from([(
        "docs".to_owned(),
        vec!["docs.example.com".to_owned(), "docs.example.org".to_owned()],
    )])
}

#[test]
fn a_host_is_answered_by_its_own_tree_and_others_by_the_default_one() {
    let manifest = discover(
        [
            "default/layout.tsx",
            "default/page.tsx",
            "default/about/page.tsx",
            "docs/layout.tsx",
            "docs/page.tsx",
            "docs/[...slug]/page.tsx",
        ],
        &Converters::default(),
        &docs_hosts(),
    )
    .expect("valid trees");
    let resolver = Resolver::new(&manifest).expect("compiles");
    let on = |host: Option<&str>, path: &str| {
        resolver
            .resolve_for(path, host)
            .map(|plan| leaf_file(&plan))
            .unwrap_or_default()
    };
    assert_eq!(on(None, "/"), "default/page.tsx");
    assert_eq!(
        on(Some("www.example.com"), "/about"),
        "default/about/page.tsx"
    );
    assert_eq!(on(Some("docs.example.com"), "/"), "docs/page.tsx");
    // A host's tree is all it sees: the other tree's more specific route
    // does not compete.
    assert_eq!(
        on(Some("DOCS.example.org"), "/about"),
        "docs/[...slug]/page.tsx"
    );
    let plan = resolver
        .resolve_for("/guide/install", Some("docs.example.com"))
        .expect("a plan");
    assert_eq!(plan.host.as_deref(), Some("docs"));
    assert_eq!(plan.root.directory, "docs");
    assert_eq!(
        plan.params,
        vec![(
            "slug".to_owned(),
            spark_router::resolve::ParamValue::List(vec!["guide".to_owned(), "install".to_owned()])
        )]
    );
    assert_eq!(resolver.resolve("/").and_then(|plan| plan.host), None);
    assert_eq!(
        resolver.root_directory(Some("docs.example.org"), None),
        Some("docs")
    );
    assert_eq!(
        resolver.root_directory(Some("example.com"), None),
        Some("default")
    );
}

#[test]
fn without_a_default_tree_other_hosts_find_no_routes() {
    let manifest =
        discover(["docs/page.tsx"], &Converters::default(), &docs_hosts()).expect("valid trees");
    let resolver = Resolver::new(&manifest).expect("compiles");
    assert!(
        resolver
            .resolve_for("/", Some("docs.example.com"))
            .is_some()
    );
    assert!(resolver.resolve_for("/", Some("www.example.com")).is_none());
    assert_eq!(resolver.root_directory(Some("www.example.com"), None), None);
}

#[test]
fn host_trees_are_checked_on_their_own() {
    let refused = |files: &[&str]| {
        discover(files.iter().copied(), &Converters::default(), &docs_hosts())
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default()
    };
    assert!(refused(&["docs/page.tsx", "docs/(x)/page.tsx"]).contains("both answer"));
    assert!(refused(&["docs/page.tsx", "page.tsx"]).contains("outside the hosts' directories"));
    assert!(refused(&["docs/page.tsx", "blog/page.tsx"]).contains("src/app/docs, src/app/default"));
    assert!(refused(&["default/page.tsx"]).contains("src/app/docs holds no routes"));
    // The same URL in two trees is two routes, not a clash.
    assert!(refused(&["docs/page.tsx", "default/page.tsx"]).is_empty());
}

#[test]
fn middleware_can_assign_a_tree_no_host_name_reaches() {
    let hosts = Hosts::from([("standalone".to_owned(), Vec::new())]);
    let manifest = discover(
        [
            "default/page.tsx",
            "default/about/page.tsx",
            "standalone/layout.tsx",
            "standalone/page.tsx",
        ],
        &Converters::default(),
        &hosts,
    )
    .expect("valid trees");
    let resolver = Resolver::new(&manifest).expect("compiles");

    // Without an assignment every host, a customer's domain too, gets the default tree.
    let plan = resolver
        .resolve_for("/", Some("shop.customer.example"))
        .expect("a plan");
    assert_eq!(leaf_file(&plan), "default/page.tsx");
    assert_eq!(plan.host, None);

    let plan = resolver
        .resolve_in("/", Some("shop.customer.example"), Some("standalone"))
        .expect("a plan");
    assert_eq!(leaf_file(&plan), "standalone/page.tsx");
    assert_eq!(plan.host.as_deref(), Some("standalone"));
    // A tree is all its requests see.
    assert!(
        resolver
            .resolve_in("/about", None, Some("standalone"))
            .is_none()
    );
    assert_eq!(
        resolver.root_directory(None, Some("standalone")),
        Some("standalone")
    );
    assert_eq!(
        resolver.root_directory(None, Some("default")),
        Some("default")
    );

    assert!(resolver.has_tree("standalone"));
    assert!(!resolver.has_tree("elsewhere"));
    assert!(resolver.resolve_in("/", None, Some("elsewhere")).is_none());
}

/// A feed whose photos open in a modal, and a login reachable from anywhere.
const GALLERY: &[&str] = &[
    "layout.tsx",
    "page.tsx",
    "login/page.tsx",
    "photo/[id:int]/page.tsx",
    "feed/layout.tsx",
    "feed/page.tsx",
    "feed/(list)/top/page.tsx",
    "feed/@modal/default.tsx",
    "feed/@modal/(..)photo/[id:int]/page.tsx",
    "feed/@modal/(...)login/page.tsx",
    "feed/@aside/default.tsx",
    "feed/@aside/page.tsx",
    "teams/[team]/layout.tsx",
    "teams/[team]/page.tsx",
    "teams/[team]/members/[member]/page.tsx",
    "teams/[team]/@dialog/default.tsx",
    "teams/[team]/@dialog/(.)members/[member]/page.tsx",
];

fn intercepted(resolver: &Resolver, from: &str, to: &str) -> Option<Plan> {
    resolver.resolve_intercepted(from, to, None, None)
}

#[test]
fn an_intercepting_route_opens_over_the_page_shown() {
    let resolver = resolver(GALLERY);
    let photo = intercepted(&resolver, "/feed", "/photo/7").expect("intercepts");
    assert!(photo.intercepted);
    assert_eq!(
        photo.params,
        vec![("id".to_owned(), ParamValue::Integer(7))]
    );
    assert_eq!(
        outline(&photo),
        "/\n\
         children=feed\n\
         children=none\n\
         aside=default:feed/@aside/default.tsx\n\
         modal=feed/@modal\n\
         children=feed/@modal/(..)photo\n\
         children=feed/@modal/(..)photo/[id:int]!"
    );
    assert_eq!(
        photo.leaf_file(),
        Some("feed/@modal/(..)photo/[id:int]/page.tsx")
    );

    // From any page below the layout, through groups.
    assert!(intercepted(&resolver, "/feed/top", "/photo/7").is_some());
    assert!(intercepted(&resolver, "/feed", "/login").is_some());
    // Not from elsewhere, and not for URLs it does not name.
    assert!(intercepted(&resolver, "/", "/photo/7").is_none());
    assert!(intercepted(&resolver, "/feed", "/photo/x").is_none());
    assert!(intercepted(&resolver, "/feed", "/feed/top").is_none());
    // The URL itself still resolves to its own page.
    assert_eq!(
        plan(&resolver, "/photo/7").leaf_file(),
        Some("photo/[id:int]/page.tsx")
    );
}

#[test]
fn an_intercepting_route_counts_from_its_layouts_url() {
    let resolver = resolver(GALLERY);
    let member =
        intercepted(&resolver, "/teams/acme", "/teams/acme/members/ada").expect("intercepts");
    assert_eq!(
        member.params,
        vec![
            ("team".to_owned(), ParamValue::from("acme")),
            ("member".to_owned(), ParamValue::from("ada")),
        ]
    );
    assert_eq!(
        outline(&member),
        "/\n\
         children=teams\n\
         children=teams/[team]\n\
         children=none\n\
         dialog=teams/[team]/@dialog\n\
         children=teams/[team]/@dialog/(.)members\n\
         children=teams/[team]/@dialog/(.)members/[member]!"
    );
    // Another team's member is not shown over this team's page.
    assert!(intercepted(&resolver, "/teams/acme", "/teams/globex/members/ada").is_none());
}
