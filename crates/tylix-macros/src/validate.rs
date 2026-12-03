//! `#[derive(Validate)]`.
//!
//! ```ignore
//! #[derive(Deserialize, Validate)]
//! struct NewPost {
//!     #[validate(max_length = 255, message = "Keep the title under 255 characters.")]
//!     title: String,                       // required + string: from the type
//!     #[validate(email)]
//!     contact: Option<String>,             // optional
//!     #[validate(one_of("draft", "published"))]
//!     status: Option<String>,
//!     #[validate(min_length = 8, confirmed)]
//!     password: String,
//! }
//! ```
//!
//! Rules: `required`, `nullable`, `string`, `integer`, `number`,
//! `boolean`, `array`, `email`, `url`, `date`, `min_length = n`,
//! `max_length = n`, `min = n`, `max = n`, `one_of(...)`,
//! `matches = "regex"`, `confirmed` (or `confirmed = "other_field"`).
//! `message = "..."` replaces every rule's message for the field;
//! `required_message = "..."` only the required one.

use proc_macro2::TokenStream;
use quote::quote;
use syn::parse::Parse;
use syn::{Data, DeriveInput, Expr, Fields, GenericArgument, Lit, LitStr, PathArguments, Type};

use crate::{apply_case, read_attrs};

fn last_segment(ty: &Type) -> Option<&syn::PathSegment> {
    match ty {
        Type::Path(p) => p.path.segments.last(),
        Type::Reference(r) => last_segment(&r.elem),
        _ => None,
    }
}

fn inner_of(ty: &Type) -> Option<&Type> {
    let seg = last_segment(ty)?;
    let PathArguments::AngleBracketed(args) = &seg.arguments else {
        return None;
    };
    args.args.iter().find_map(|a| match a {
        GenericArgument::Type(t) => Some(t),
        _ => None,
    })
}

// The rule a Rust type implies for its JSON value.
fn type_rule(ty: &Type) -> Option<TokenStream> {
    let name = last_segment(ty)?.ident.to_string();
    Some(match name.as_str() {
        "String" | "str" | "Cow" => quote! { ::tylix::validate::Rule::IsString },
        "i8" | "i16" | "i32" | "i64" | "i128" | "isize" | "u8" | "u16" | "u32" | "u64" | "u128" | "usize" => {
            quote! { ::tylix::validate::Rule::IsInteger }
        }
        "f32" | "f64" => quote! { ::tylix::validate::Rule::IsNumber },
        "bool" => quote! { ::tylix::validate::Rule::IsBoolean },
        "Vec" | "VecDeque" | "HashSet" | "BTreeSet" => quote! { ::tylix::validate::Rule::IsArray },
        _ => return None,
    })
}

fn number(expr: &Expr) -> syn::Result<f64> {
    let (neg, expr) = match expr {
        Expr::Unary(u) if matches!(u.op, syn::UnOp::Neg(_)) => (true, &*u.expr),
        other => (false, other),
    };
    let value = match expr {
        Expr::Lit(l) => match &l.lit {
            Lit::Int(i) => i.base10_parse::<f64>()?,
            Lit::Float(f) => f.base10_parse::<f64>()?,
            _ => return Err(syn::Error::new_spanned(expr, "expected a number")),
        },
        _ => return Err(syn::Error::new_spanned(expr, "expected a number")),
    };
    Ok(if neg { -value } else { value })
}

pub(crate) fn expand(input: &DeriveInput) -> syn::Result<TokenStream> {
    let ident = &input.ident;
    let container = read_attrs(&input.attrs)?;
    let Data::Struct(data) = &input.data else {
        return Err(syn::Error::new_spanned(
            ident,
            "derive(Validate) works on structs with named fields",
        ));
    };
    let Fields::Named(fields) = &data.fields else {
        return Err(syn::Error::new_spanned(
            ident,
            "derive(Validate) works on structs with named fields",
        ));
    };
    let mut entries = Vec::new();
    for field in &fields.named {
        let serde = read_attrs(&field.attrs)?;
        if serde.skip {
            continue;
        }
        let field_ident = field.ident.as_ref().expect("named field");
        let raw = field_ident.to_string();
        let raw = raw.strip_prefix("r#").unwrap_or(&raw);
        let key = match &serde.rename {
            Some(r) => r.clone(),
            None => apply_case(raw, container.rename_all.as_deref(), field_ident.span())?,
        };
        let is_option = last_segment(&field.ty).is_some_and(|s| s.ident == "Option");
        let value_ty = if is_option {
            inner_of(&field.ty).unwrap_or(&field.ty)
        } else {
            &field.ty
        };

        let mut required = !is_option && !serde.default;
        let mut nullable = false;
        let mut explicit_type: Option<TokenStream> = None;
        let mut constraints: Vec<TokenStream> = Vec::new();
        let mut message: Option<String> = None;
        let mut required_message: Option<String> = None;
        for attr in field.attrs.iter().filter(|a| a.path().is_ident("validate")) {
            attr.parse_nested_meta(|meta| {
                let name = meta.path.get_ident().map(|i| i.to_string()).unwrap_or_default();
                let rule = |r: TokenStream| quote! { ::tylix::validate::Rule::#r };
                match name.as_str() {
                    "required" => required = true,
                    "optional" => required = false,
                    "nullable" => nullable = true,
                    "string" => explicit_type = Some(rule(quote! { IsString })),
                    "integer" => explicit_type = Some(rule(quote! { IsInteger })),
                    "number" => explicit_type = Some(rule(quote! { IsNumber })),
                    "boolean" => explicit_type = Some(rule(quote! { IsBoolean })),
                    "array" => explicit_type = Some(rule(quote! { IsArray })),
                    "email" => constraints.push(rule(quote! { IsEmail })),
                    "url" => constraints.push(rule(quote! { IsUrl })),
                    "date" => constraints.push(rule(quote! { IsDate })),
                    "min_length" | "max_length" | "min" | "max" => {
                        let n = number(&meta.value()?.parse::<Expr>()?)?;
                        let variant = match name.as_str() {
                            "min_length" => quote! { MinLength },
                            "max_length" => quote! { MaxLength },
                            "min" => quote! { Min },
                            _ => quote! { Max },
                        };
                        constraints.push(quote! { ::tylix::validate::Rule::#variant(#n) });
                    }
                    "one_of" => {
                        let content;
                        syn::parenthesized!(content in meta.input);
                        let items = content.parse_terminated(Lit::parse, syn::Token![,])?;
                        let values: Vec<TokenStream> = items
                            .iter()
                            .map(|lit| match lit {
                                Lit::Str(s) => {
                                    let v = s.value();
                                    quote! { ::tylix::validate::json_value(::tylix::validate::JsonLit::Str(#v)) }
                                }
                                Lit::Int(i) => {
                                    let v: f64 = i.base10_parse().unwrap_or_default();
                                    quote! { ::tylix::validate::json_value(::tylix::validate::JsonLit::Num(#v)) }
                                }
                                Lit::Float(f) => {
                                    let v: f64 = f.base10_parse().unwrap_or_default();
                                    quote! { ::tylix::validate::json_value(::tylix::validate::JsonLit::Num(#v)) }
                                }
                                Lit::Bool(b) => {
                                    let v = b.value;
                                    quote! { ::tylix::validate::json_value(::tylix::validate::JsonLit::Bool(#v)) }
                                }
                                other => quote! { compile_error!(concat!("one_of takes strings, numbers or booleans: ", stringify!(#other))) },
                            })
                            .collect();
                        constraints.push(quote! { ::tylix::validate::Rule::OneOf(::std::vec![#(#values),*]) });
                    }
                    "matches" => {
                        let pattern = meta.value()?.parse::<LitStr>()?;
                        if let Err(err) = regex_check(&pattern.value()) {
                            return Err(syn::Error::new(pattern.span(), format!("invalid regex: {err}")));
                        }
                        constraints.push(quote! { ::tylix::validate::Rule::Matches(::tylix::validate::pattern(#pattern)) });
                    }
                    "confirmed" => {
                        if meta.input.peek(syn::Token![=]) {
                            let other = meta.value()?.parse::<LitStr>()?.value();
                            constraints.push(quote! { ::tylix::validate::Rule::Confirmed(::std::option::Option::Some(::std::string::String::from(#other))) });
                        } else {
                            constraints.push(quote! { ::tylix::validate::Rule::Confirmed(::std::option::Option::None) });
                        }
                    }
                    "message" => message = Some(meta.value()?.parse::<LitStr>()?.value()),
                    "required_message" => required_message = Some(meta.value()?.parse::<LitStr>()?.value()),
                    _ => return Err(meta.error(format!("unknown validate rule `{name}`"))),
                }
                Ok(())
            })?;
        }
        let msg = |m: &Option<String>| match m {
            Some(m) => quote! { ::std::option::Option::Some(::std::string::String::from(#m)) },
            None => quote! { ::std::option::Option::None },
        };
        let general = msg(&message);
        let mut checks = Vec::new();
        if required {
            let m = msg(&required_message.clone().or(message.clone()));
            checks.push(quote! { ::tylix::validate::Check { rule: ::tylix::validate::Rule::Required, message: #m } });
        }
        if nullable {
            checks.push(quote! { ::tylix::validate::Check { rule: ::tylix::validate::Rule::Nullable, message: ::std::option::Option::None } });
        }
        if let Some(t) = explicit_type.or_else(|| type_rule(value_ty)) {
            checks.push(quote! { ::tylix::validate::Check { rule: #t, message: #general } });
        }
        for c in constraints {
            checks.push(quote! { ::tylix::validate::Check { rule: #c, message: #general } });
        }
        entries.push(quote! { (#key, ::std::vec![#(#checks),*]) });
    }
    Ok(quote! {
        impl ::tylix::validate::Validate for #ident {
            fn rules() -> ::std::vec::Vec<(&'static str, ::std::vec::Vec<::tylix::validate::Check>)> {
                ::std::vec![#(#entries),*]
            }
        }
    })
}

// A light check of a regex at compile time (balanced groups and classes);
// the regex crate checks it fully when the rules are first built.
fn regex_check(pattern: &str) -> Result<(), String> {
    let mut depth = 0i32;
    let mut class = false;
    let mut escaped = false;
    for c in pattern.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' => escaped = true,
            '[' if !class => class = true,
            ']' if class => class = false,
            '(' if !class => depth += 1,
            ')' if !class => depth -= 1,
            _ => {}
        }
        if depth < 0 {
            return Err("unbalanced )".into());
        }
    }
    if depth != 0 || class {
        return Err("unclosed group or class".into());
    }
    Ok(())
}
