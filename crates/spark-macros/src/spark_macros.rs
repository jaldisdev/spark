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

//! `#[command]` and `commands![…]`, re-exported as `spark::command` and
//! `spark::commands`.

use proc_macro::TokenStream;
use proc_macro2::Span;
use quote::{format_ident, quote};
use syn::parse::{Parse, ParseStream};
use syn::punctuated::Punctuated;
use syn::{
    FnArg, GenericArgument, ItemFn, LitStr, Pat, Path, PathArguments, ReturnType, Token, Type,
    parse_macro_input,
};

/// Turn a function into a command that server JavaScript can call through
/// `spark:plugin/<plugin>`.
///
/// Parameters must implement `serde::Deserialize` and the result
/// `serde::Serialize`; a `Result` is unwrapped, its error becoming a thrown
/// `Error`. A first parameter of type `CommandContext` receives the calling
/// request and the plugin's state instead of an argument.
///
/// `#[command(returns = "…")]` overrides the TypeScript return type when it
/// cannot be inferred from the Rust type.
#[proc_macro_attribute]
pub fn command(attributes: TokenStream, item: TokenStream) -> TokenStream {
    let options = parse_macro_input!(attributes as CommandOptions);
    let function = parse_macro_input!(item as ItemFn);
    match expand_command(&options, &function) {
        Ok(expanded) => expanded.into(),
        Err(error) => error.to_compile_error().into(),
    }
}

/// The commands a plugin offers: `spark::commands![lookup, tree]`.
#[proc_macro]
pub fn commands(input: TokenStream) -> TokenStream {
    let paths = parse_macro_input!(input with Punctuated::<Path, Token![,]>::parse_terminated);
    let constructors = paths.iter().map(|path| {
        let mut constructor = path.clone();
        if let Some(last) = constructor.segments.last_mut() {
            last.ident = format_ident!("__spark_command_{}", last.ident);
        }
        quote! { #constructor() }
    });
    quote! { [#(#constructors),*] }.into()
}

#[derive(Default)]
struct CommandOptions {
    returns: Option<LitStr>,
}

impl Parse for CommandOptions {
    fn parse(input: ParseStream<'_>) -> syn::Result<Self> {
        let mut options = Self::default();
        while !input.is_empty() {
            let key: syn::Ident = input.parse()?;
            input.parse::<Token![=]>()?;
            if key == "returns" {
                options.returns = Some(input.parse()?);
            } else {
                return Err(syn::Error::new(key.span(), "the only option is `returns`"));
            }
            if !input.is_empty() {
                input.parse::<Token![,]>()?;
            }
        }
        Ok(options)
    }
}

fn expand_command(
    options: &CommandOptions,
    function: &ItemFn,
) -> syn::Result<proc_macro2::TokenStream> {
    let name = &function.sig.ident;
    let visibility = &function.vis;
    let constructor = format_ident!("__spark_command_{}", name);
    let name_literal = LitStr::new(&name.to_string(), name.span());

    if !function.sig.generics.params.is_empty() {
        return Err(syn::Error::new_spanned(
            &function.sig.generics,
            "a command cannot be generic",
        ));
    }

    let mut takes_context = false;
    let mut parameters = Vec::new();
    for (index, input) in function.sig.inputs.iter().enumerate() {
        let FnArg::Typed(typed) = input else {
            return Err(syn::Error::new_spanned(
                input,
                "a command cannot take `self`",
            ));
        };
        if index == 0 && is_named(&typed.ty, "CommandContext") {
            takes_context = true;
            continue;
        }
        let Pat::Ident(pattern) = typed.pat.as_ref() else {
            return Err(syn::Error::new_spanned(
                &typed.pat,
                "command parameters need plain names",
            ));
        };
        parameters.push((pattern.ident.clone(), typed.ty.as_ref().clone()));
    }

    let bindings = parameters.iter().map(|(ident, kind)| {
        let label = LitStr::new(&ident.to_string(), ident.span());
        quote! {
            let #ident: #kind = ::spark::command::__private::parameter(&mut parameters, #label)?;
        }
    });
    let arguments = parameters.iter().map(|(ident, _)| ident);
    let context_argument = takes_context.then(|| quote! { context, });
    let context_parameter = if takes_context {
        format_ident!("context")
    } else {
        format_ident!("_context")
    };
    let call = quote! { #name(#context_argument #(#arguments),*) };

    let output = match &function.sig.output {
        ReturnType::Default => None,
        ReturnType::Type(_, kind) => Some(kind.as_ref()),
    };
    let returns_result = output.is_some_and(|kind| is_named(kind, "Result"));
    let finish = if returns_result {
        quote! { ::spark::command::__private::finish_result }
    } else {
        quote! { ::spark::command::__private::finish_value }
    };

    let body = if function.sig.asyncness.is_some() {
        quote! {
            ::spark::command::CommandCall::Async(::std::sync::Arc::new(|#context_parameter, parameters| {
                ::std::boxed::Box::pin(async move {
                    let mut parameters = parameters.into_iter();
                    #(#bindings)*
                    #finish(#call.await)
                })
            }))
        }
    } else {
        quote! {
            ::spark::command::CommandCall::Sync(::std::sync::Arc::new(|#context_parameter, parameters| {
                let mut parameters = parameters.into_iter();
                #(#bindings)*
                #finish(#call)
            }))
        }
    };

    let parameter_types = parameters.iter().map(|(ident, kind)| {
        let label = LitStr::new(&ident.to_string(), ident.span());
        let typescript = LitStr::new(&typescript_type(kind), Span::call_site());
        quote! { (::std::string::String::from(#label), ::std::string::String::from(#typescript)) }
    });
    let returns = match &options.returns {
        Some(literal) => literal.clone(),
        None => {
            let inferred = output.map_or_else(
                || "void".to_owned(),
                |kind| {
                    if returns_result {
                        result_value_type(kind)
                    } else {
                        typescript_type(kind)
                    }
                },
            );
            LitStr::new(&inferred, Span::call_site())
        }
    };

    Ok(quote! {
        #function

        #[doc(hidden)]
        #visibility fn #constructor() -> ::spark::command::Command {
            ::spark::command::Command {
                name: #name_literal,
                call: #body,
                signature: ::spark::command::Signature {
                    parameters: ::std::vec![#(#parameter_types),*],
                    returns: ::std::string::String::from(#returns),
                },
            }
        }
    })
}

fn last_segment(kind: &Type) -> Option<&syn::PathSegment> {
    match kind {
        Type::Path(path) => path.path.segments.last(),
        Type::Reference(reference) => last_segment(&reference.elem),
        _ => None,
    }
}

fn is_named(kind: &Type, name: &str) -> bool {
    last_segment(kind).is_some_and(|segment| segment.ident == name)
}

fn type_arguments(segment: &syn::PathSegment) -> Vec<&Type> {
    match &segment.arguments {
        PathArguments::AngleBracketed(arguments) => arguments
            .args
            .iter()
            .filter_map(|argument| match argument {
                GenericArgument::Type(kind) => Some(kind),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn result_value_type(kind: &Type) -> String {
    last_segment(kind)
        .and_then(|segment| type_arguments(segment).first().copied())
        .map_or_else(|| "unknown".to_owned(), typescript_type)
}

/// The TypeScript type a Rust type serialises to with serde's defaults.
/// Anything not recognised is `unknown`; `#[command(returns = "…")]` covers
/// results, and arguments stay correct at runtime either way.
fn typescript_type(kind: &Type) -> String {
    match kind {
        Type::Tuple(tuple) if tuple.elems.is_empty() => "null".to_owned(),
        Type::Tuple(tuple) => {
            let items: Vec<String> = tuple.elems.iter().map(typescript_type).collect();
            format!("[{}]", items.join(", "))
        }
        Type::Slice(slice) => format!("{}[]", wrap(&typescript_type(&slice.elem))),
        Type::Array(array) => format!("{}[]", wrap(&typescript_type(&array.elem))),
        Type::Reference(reference) => typescript_type(&reference.elem),
        Type::Path(_) => {
            let Some(segment) = last_segment(kind) else {
                return "unknown".to_owned();
            };
            let arguments = type_arguments(segment);
            match (segment.ident.to_string().as_str(), arguments.as_slice()) {
                ("String" | "str" | "char" | "Cow", _) => "string".to_owned(),
                ("bool", _) => "boolean".to_owned(),
                (
                    "i8" | "i16" | "i32" | "i64" | "isize" | "u8" | "u16" | "u32" | "u64" | "usize"
                    | "f32" | "f64",
                    _,
                ) => "number".to_owned(),
                ("Option", [inner]) => format!("{} | null", typescript_type(inner)),
                ("Vec" | "VecDeque" | "HashSet" | "BTreeSet", [inner]) => {
                    format!("{}[]", wrap(&typescript_type(inner)))
                }
                ("HashMap" | "BTreeMap", [_, value]) => {
                    format!("Record<string, {}>", typescript_type(value))
                }
                ("Box" | "Arc" | "Rc", [inner]) => typescript_type(inner),
                _ => "unknown".to_owned(),
            }
        }
        _ => "unknown".to_owned(),
    }
}

/// Parenthesise a union before appending `[]`.
fn wrap(typescript: &str) -> String {
    if typescript.contains('|') {
        format!("({typescript})")
    } else {
        typescript.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typescript(rust: &str) -> String {
        typescript_type(&syn::parse_str::<Type>(rust).expect("a type"))
    }

    #[test]
    fn common_types_map_to_their_serialized_shape() {
        assert_eq!(typescript("String"), "string");
        assert_eq!(typescript("&str"), "string");
        assert_eq!(typescript("u64"), "number");
        assert_eq!(typescript("bool"), "boolean");
        assert_eq!(typescript("Vec<String>"), "string[]");
        assert_eq!(typescript("Option<u8>"), "number | null");
        assert_eq!(typescript("Vec<Option<u8>>"), "(number | null)[]");
        assert_eq!(
            typescript("std::collections::HashMap<String, Vec<i32>>"),
            "Record<string, number[]>"
        );
        assert_eq!(typescript("(String, bool)"), "[string, boolean]");
        assert_eq!(typescript("()"), "null");
        assert_eq!(typescript("Arc<str>"), "string");
        assert_eq!(typescript("MyStruct"), "unknown");
    }

    #[test]
    fn a_result_contributes_its_value_type() {
        let kind = syn::parse_str::<Type>("Result<Vec<String>, MyError>").expect("a type");
        assert_eq!(result_value_type(&kind), "string[]");
    }
}
