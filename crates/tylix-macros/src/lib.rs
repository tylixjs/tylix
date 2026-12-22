//! The derive macros of `tylix` (re-exported there):
//!
//! - `#[derive(Model)]`: a table as a Rust type (`Post::find(db, 7)`).
//! - `#[derive(Validate)]`: a request body's rules, for `Valid<T>`.
//! - `#[derive(Api)]`, below.
//!
//! `#[derive(Api)]`: describes a Rust type in TypeScript, so the app's
//! typed API client (`app/types/api.d.ts`) knows what a Rust route takes
//! and returns. Use it next to serde's derives; it follows their names:
//!
//! ```ignore
//! #[derive(Serialize, Api)]
//! #[serde(rename_all = "camelCase")]
//! pub struct Post {
//!     pub id: i64,
//!     pub title: String,
//!     pub cover_image: Option<String>,   // coverImage: string | null
//!     #[serde(skip)]
//!     pub secret: String,                // not in the type
//!     #[api(type = "`/uploads/${string}`")]
//!     pub path: String,                  // your own TypeScript
//! }
//!
//! #[derive(Serialize, Api)]
//! #[serde(rename_all = "lowercase")]
//! pub enum Status { Draft, Published }   // "draft" | "published"
//! ```
//!
//! Supported: structs with named fields (an `interface`), newtype structs
//! (the inner type), and enums whose variants have no fields (a union of
//! strings). Serde attributes read: `rename`, `rename_all`, `skip`,
//! `skip_serializing`, `default` and `skip_serializing_if` (an optional
//! field).

mod model;
mod validate;

use proc_macro::TokenStream;
use proc_macro2::Span;
use quote::quote;
use syn::{Attribute, Data, DeriveInput, Fields, LitStr, parse_macro_input};

/// `#[derive(Model)]`: a table as a Rust type (see `tylix::db::Model`).
#[proc_macro_derive(Model, attributes(model))]
pub fn derive_model(input: TokenStream) -> TokenStream {
    let input = parse_macro_input!(input as DeriveInput);
    match model::expand(&input) {
        Ok(tokens) => tokens.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

/// `#[derive(Validate)]`: a request body's rules (see `tylix::validate`).
#[proc_macro_derive(Validate, attributes(validate))]
pub fn derive_validate(input: TokenStream) -> TokenStream {
    let input = parse_macro_input!(input as DeriveInput);
    match validate::expand(&input) {
        Ok(tokens) => tokens.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

#[proc_macro_derive(Api, attributes(api))]
pub fn derive_api(input: TokenStream) -> TokenStream {
    let input = parse_macro_input!(input as DeriveInput);
    match expand(&input) {
        Ok(tokens) => tokens.into(),
        Err(err) => err.to_compile_error().into(),
    }
}

#[derive(Default)]
pub(crate) struct SerdeAttrs {
    pub(crate) rename: Option<String>,
    pub(crate) rename_all: Option<String>,
    pub(crate) skip: bool,
    pub(crate) optional: bool,
    /// `#[serde(default)]` (not skip_serializing_if): may be missing on input.
    pub(crate) default: bool,
    pub(crate) ts_type: Option<String>,
}

pub(crate) fn read_attrs(attrs: &[Attribute]) -> syn::Result<SerdeAttrs> {
    let mut out = SerdeAttrs::default();
    for attr in attrs {
        if attr.path().is_ident("serde") {
            attr.parse_nested_meta(|meta| {
                let name = meta.path.get_ident().map(|i| i.to_string()).unwrap_or_default();
                match name.as_str() {
                    "rename" => {
                        // rename = "x" or rename(serialize = "x", ...)
                        if meta.input.peek(syn::Token![=]) {
                            out.rename = Some(meta.value()?.parse::<LitStr>()?.value());
                        } else {
                            meta.parse_nested_meta(|inner| {
                                if inner.path.is_ident("serialize") {
                                    out.rename = Some(inner.value()?.parse::<LitStr>()?.value());
                                } else {
                                    let _ = inner.value()?.parse::<LitStr>()?;
                                }
                                Ok(())
                            })?;
                        }
                    }
                    "rename_all" => {
                        if meta.input.peek(syn::Token![=]) {
                            out.rename_all = Some(meta.value()?.parse::<LitStr>()?.value());
                        } else {
                            meta.parse_nested_meta(|inner| {
                                if inner.path.is_ident("serialize") {
                                    out.rename_all = Some(inner.value()?.parse::<LitStr>()?.value());
                                } else {
                                    let _ = inner.value()?.parse::<LitStr>()?;
                                }
                                Ok(())
                            })?;
                        }
                    }
                    "skip" | "skip_serializing" => out.skip = true,
                    "default" | "skip_serializing_if" => {
                        out.optional = true;
                        if name == "default" {
                            out.default = true;
                        }
                        if meta.input.peek(syn::Token![=]) {
                            let _ = meta.value()?.parse::<LitStr>()?;
                        }
                    }
                    "flatten" => {
                        return Err(
                            meta.error("derive(Api) doesn't support #[serde(flatten)] yet; use #[api(type = \"...\")]")
                        );
                    }
                    _ => {
                        // Anything else (deny_unknown_fields, with = "...", ...)
                        // doesn't change the shape: skip its value.
                        if meta.input.peek(syn::Token![=]) {
                            let _: syn::Expr = meta.value()?.parse()?;
                        } else if meta.input.peek(syn::token::Paren) {
                            let _ = meta.parse_nested_meta(|inner| {
                                if inner.input.peek(syn::Token![=]) {
                                    let _: syn::Expr = inner.value()?.parse()?;
                                }
                                Ok(())
                            });
                        }
                    }
                }
                Ok(())
            })?;
        } else if attr.path().is_ident("api") {
            attr.parse_nested_meta(|meta| {
                if meta.path.is_ident("type") {
                    out.ts_type = Some(meta.value()?.parse::<LitStr>()?.value());
                    Ok(())
                } else if meta.path.is_ident("skip") {
                    out.skip = true;
                    Ok(())
                } else {
                    Err(meta.error("expected #[api(type = \"...\")] or #[api(skip)]"))
                }
            })?;
        }
    }
    Ok(out)
}

pub(crate) fn words(name: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = name.chars().collect();
    for (i, c) in chars.iter().enumerate() {
        if *c == '_' || *c == '-' {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
            continue;
        }
        let boundary = c.is_uppercase()
            && !current.is_empty()
            && (chars[i - 1].is_lowercase() || chars.get(i + 1).is_some_and(|n| n.is_lowercase()));
        if boundary {
            words.push(std::mem::take(&mut current));
        }
        current.push(*c);
    }
    if !current.is_empty() {
        words.push(current);
    }
    words.into_iter().map(|w| w.to_lowercase()).collect()
}

fn capitalize(word: &str) -> String {
    let mut chars = word.chars();
    chars
        .next()
        .map(|c| c.to_uppercase().collect::<String>() + chars.as_str())
        .unwrap_or_default()
}

// serde's rename_all rules.
pub(crate) fn apply_case(name: &str, rule: Option<&str>, span: Span) -> syn::Result<String> {
    let Some(rule) = rule else { return Ok(name.to_string()) };
    let w = words(name);
    Ok(match rule {
        "lowercase" => name.to_lowercase(),
        "UPPERCASE" => name.to_uppercase(),
        "snake_case" => w.join("_"),
        "SCREAMING_SNAKE_CASE" => w.join("_").to_uppercase(),
        "kebab-case" => w.join("-"),
        "SCREAMING-KEBAB-CASE" => w.join("-").to_uppercase(),
        "camelCase" => w
            .iter()
            .enumerate()
            .map(|(i, x)| if i == 0 { x.clone() } else { capitalize(x) })
            .collect(),
        "PascalCase" => w.iter().map(|x| capitalize(x)).collect(),
        other => return Err(syn::Error::new(span, format!("unknown rename_all rule {other:?}"))),
    })
}

fn ts_key(name: &str) -> String {
    let ident = name
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$');
    if ident { name.to_string() } else { format!("{name:?}") }
}

fn expand(input: &DeriveInput) -> syn::Result<proc_macro2::TokenStream> {
    if !input.generics.params.is_empty() {
        return Err(syn::Error::new_spanned(
            &input.generics,
            "derive(Api) doesn't support generic types yet",
        ));
    }
    let ident = &input.ident;
    let container = read_attrs(&input.attrs)?;
    let name = container.rename.clone().unwrap_or_else(|| ident.to_string());

    let body = match &input.data {
        Data::Struct(data) => match &data.fields {
            Fields::Named(fields) => {
                let mut lines = Vec::new();
                for field in &fields.named {
                    let attrs = read_attrs(&field.attrs)?;
                    if attrs.skip {
                        continue;
                    }
                    let field_ident = field.ident.as_ref().expect("named field");
                    let raw = field_ident.to_string();
                    let raw = raw.strip_prefix("r#").unwrap_or(&raw);
                    let key = match attrs.rename {
                        Some(r) => r,
                        None => apply_case(raw, container.rename_all.as_deref(), field_ident.span())?,
                    };
                    let key = format!("{}{}", ts_key(&key), if attrs.optional { "?" } else { "" });
                    let ty = &field.ty;
                    let ts = match attrs.ts_type {
                        Some(t) => quote! { ::std::string::String::from(#t) },
                        None => quote! { <#ty as ::tylix::api::TsType>::ts(defs) },
                    };
                    lines.push(quote! { body.push_str(&::std::format!("  {}: {}\n", #key, #ts)); });
                }
                quote! {
                    defs.define(#name, |defs| {
                        let mut body = ::std::string::String::new();
                        #(#lines)*
                        ::std::format!("export interface {} {{\n{}}}", #name, body)
                    })
                }
            }
            Fields::Unnamed(fields) if fields.unnamed.len() == 1 => {
                let ty = &fields.unnamed[0].ty;
                match container.ts_type {
                    Some(t) => quote! { ::std::string::String::from(#t) },
                    None => quote! { <#ty as ::tylix::api::TsType>::ts(defs) },
                }
            }
            Fields::Unnamed(fields) => {
                let tys = fields.unnamed.iter().map(|f| &f.ty);
                quote! {
                    {
                        let parts: ::std::vec::Vec<::std::string::String> = ::std::vec![#(<#tys as ::tylix::api::TsType>::ts(defs)),*];
                        ::std::format!("[{}]", parts.join(", "))
                    }
                }
            }
            Fields::Unit => quote! { ::std::string::String::from("null") },
        },
        Data::Enum(data) => {
            let mut names = Vec::new();
            for variant in &data.variants {
                if !matches!(variant.fields, Fields::Unit) {
                    return Err(syn::Error::new_spanned(
                        variant,
                        "derive(Api) supports enums whose variants have no fields",
                    ));
                }
                let attrs = read_attrs(&variant.attrs)?;
                if attrs.skip {
                    continue;
                }
                let value = match attrs.rename {
                    Some(r) => r,
                    None => apply_case(
                        &variant.ident.to_string(),
                        container.rename_all.as_deref(),
                        variant.ident.span(),
                    )?,
                };
                names.push(format!("{value:?}"));
            }
            let union = if names.is_empty() {
                "never".to_string()
            } else {
                names.join(" | ")
            };
            quote! { defs.define(#name, |_| ::std::format!("export type {} = {}", #name, #union)) }
        }
        Data::Union(u) => {
            // The span, not the token: copying a token needs a syn feature that
            // only some apps' other dependencies turn on.
            return Err(syn::Error::new(
                u.union_token.span,
                "derive(Api) doesn't support unions",
            ));
        }
    };

    Ok(quote! {
        impl ::tylix::api::TsType for #ident {
            fn ts(defs: &mut ::tylix::api::Definitions) -> ::std::string::String {
                #body
            }
        }
    })
}
