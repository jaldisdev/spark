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

fn main() {
    // The `libvips` crate links `vips` by name only, which finds it where the
    // system keeps libraries (Linux) but not elsewhere (Homebrew); pkg-config
    // knows where it is.
    #[cfg(feature = "libvips")]
    if let Err(error) = pkg_config::Config::new()
        .atleast_version("8.10")
        .probe("vips")
    {
        println!("cargo::warning=libvips was not found through pkg-config: {error}");
    }
}
