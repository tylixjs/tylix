//! `#[derive(Model)]`.
//!
//! ```ignore
//! #[derive(Model, Serialize, Deserialize)]
//! #[model(table = "posts", soft_deletes, fillable(title, body, user_id), has_many(comments = Comment))]
//! pub struct Post {
//!     pub id: i64,
//!     pub title: String,
//!     pub body: String,
//!     #[model(belongs_to = User)]
//!     pub user_id: i64,
//!     pub deleted_at: Option<String>,
//!     pub created_at: String,
//!     pub updated_at: String,
//! }
//! ```
//!
//! Gives `Post::query(db)`, `Post::find(db, id)`, `Post::all(db)`,
//! `Post::create(db, input)`, `post.update(db, input)`, `post.delete(db)`
//! (and `force_delete` / `restore` with soft deletes), `post.user(db)`
//! for `belongs_to` and `post.comments(db)` for `has_many`.
//!
//! Struct options: `table = "..."` (default: the plural snake_case name),
//! `key = "..."` (default `id`), `timestamps = false`, `soft_deletes`,
//! `fillable(...)`, `has_many(name = Type)` with an optional
//! `foreign_key = "..."` (default `<model>_id`).

use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use syn::{Data, DeriveInput, Fields, LitStr};

use crate::words;

fn plural(word: &str) -> String {
    let vowel = |c: char| "aeiou".contains(c);
    if let Some(stem) = word.strip_suffix('y')
        && !stem.ends_with(vowel)
        && !stem.is_empty()
    {
        return format!("{stem}ies");
    }
    if ["s", "x", "z", "ch", "sh"].iter().any(|e| word.ends_with(e)) {
        return format!("{word}es");
    }
    format!("{word}s")
}

struct HasMany {
    name: syn::Ident,
    ty: syn::Path,
    foreign_key: Option<String>,
}

pub(crate) fn expand(input: &DeriveInput) -> syn::Result<TokenStream> {
    let ident = &input.ident;
    let snake = words(&ident.to_string()).join("_");
    let mut table = plural(&snake);
    let mut key = "id".to_string();
    let mut timestamps = true;
    let mut soft_deletes = false;
    let mut fillable: Vec<String> = Vec::new();
    let mut has_many: Vec<HasMany> = Vec::new();
    for attr in input.attrs.iter().filter(|a| a.path().is_ident("model")) {
        attr.parse_nested_meta(|meta| {
            let name = meta.path.get_ident().map(|i| i.to_string()).unwrap_or_default();
            match name.as_str() {
                "table" => table = meta.value()?.parse::<LitStr>()?.value(),
                "key" => key = meta.value()?.parse::<LitStr>()?.value(),
                "timestamps" => {
                    timestamps = if meta.input.peek(syn::Token![=]) {
                        meta.value()?.parse::<syn::LitBool>()?.value
                    } else {
                        true
                    }
                }
                "soft_deletes" => soft_deletes = true,
                "fillable" => meta.parse_nested_meta(|inner| {
                    let column = inner
                        .path
                        .get_ident()
                        .map(|i| i.to_string())
                        .ok_or_else(|| inner.error("expected a column name"))?;
                    fillable.push(column);
                    Ok(())
                })?,
                "has_many" => {
                    let mut relation: Option<(syn::Ident, syn::Path)> = None;
                    let mut foreign_key = None;
                    meta.parse_nested_meta(|inner| {
                        if inner.path.is_ident("foreign_key") {
                            foreign_key = Some(inner.value()?.parse::<LitStr>()?.value());
                        } else {
                            let name = inner
                                .path
                                .get_ident()
                                .cloned()
                                .ok_or_else(|| inner.error("expected name = Type"))?;
                            relation = Some((name, inner.value()?.parse::<syn::Path>()?));
                        }
                        Ok(())
                    })?;
                    let (name, ty) = relation.ok_or_else(|| meta.error("has_many(name = Type)"))?;
                    has_many.push(HasMany { name, ty, foreign_key });
                }
                _ => return Err(meta.error(format!("unknown model option `{name}`"))),
            }
            Ok(())
        })?;
    }

    let Data::Struct(data) = &input.data else {
        return Err(syn::Error::new_spanned(
            ident,
            "derive(Model) works on structs with named fields",
        ));
    };
    let Fields::Named(fields) = &data.fields else {
        return Err(syn::Error::new_spanned(
            ident,
            "derive(Model) works on structs with named fields",
        ));
    };
    let key_field = fields
        .named
        .iter()
        .find(|f| f.ident.as_ref().is_some_and(|i| *i == key))
        .ok_or_else(|| {
            syn::Error::new_spanned(
                ident,
                format!("derive(Model): no `{key}` field (set `#[model(key = \"...\")]`)"),
            )
        })?
        .ident
        .clone()
        .expect("named");

    let mut belongs_to = Vec::new();
    for field in &fields.named {
        let field_ident = field.ident.clone().expect("named");
        for attr in field.attrs.iter().filter(|a| a.path().is_ident("model")) {
            attr.parse_nested_meta(|meta| {
                if meta.path.is_ident("belongs_to") {
                    let ty: syn::Path = meta.value()?.parse()?;
                    let raw = field_ident.to_string();
                    let method = raw.strip_suffix("_id").unwrap_or(&raw).to_string();
                    let method = format_ident!("{}", method);
                    belongs_to.push(quote! {
                        /// The row this one belongs to.
                        pub async fn #method(&self, db: &::tylix::db::Db) -> ::std::result::Result<::std::option::Option<#ty>, ::tylix::db::DbError> {
                            let key = ::tylix::db::to_value(&self.#field_ident);
                            ::tylix::db::model_ops::belongs_to::<#ty>(db, key).await
                        }
                    });
                    Ok(())
                } else {
                    Err(meta.error("expected #[model(belongs_to = Type)]"))
                }
            })?;
        }
    }

    let many: Vec<TokenStream> = has_many
        .iter()
        .map(|h| {
            let (name, ty) = (&h.name, &h.ty);
            let fk = h.foreign_key.clone().unwrap_or_else(|| format!("{snake}_id"));
            quote! {
                /// The rows that belong to this one.
                pub fn #name<'a>(&self, db: &'a ::tylix::db::Db) -> ::tylix::db::ModelQuery<'a, #ty> {
                    ::tylix::db::model_ops::has_many::<#ty>(db, #fk, <Self as ::tylix::db::Model>::key(self))
                }
            }
        })
        .collect();

    let soft = if soft_deletes {
        quote! {
            /// Removes the row for good.
            pub async fn force_delete(&self, db: &::tylix::db::Db) -> ::std::result::Result<bool, ::tylix::db::DbError> {
                ::tylix::db::model_ops::force_delete::<Self>(db, self).await
            }
            /// Brings a deleted row back.
            pub async fn restore(&self, db: &::tylix::db::Db) -> ::std::result::Result<bool, ::tylix::db::DbError> {
                ::tylix::db::model_ops::restore::<Self>(db, self).await
            }
            /// Queries that include deleted rows.
            pub fn with_trashed(db: &::tylix::db::Db) -> ::tylix::db::ModelQuery<'_, Self> {
                ::tylix::db::model_ops::with_trashed::<Self>(db)
            }
        }
    } else {
        quote! {}
    };

    Ok(quote! {
        impl ::tylix::db::Model for #ident {
            const TABLE: &'static str = #table;
            const KEY: &'static str = #key;
            const TIMESTAMPS: bool = #timestamps;
            const SOFT_DELETES: bool = #soft_deletes;
            const FILLABLE: &'static [&'static str] = &[#(#fillable),*];
            fn key(&self) -> ::tylix::db::Value {
                ::tylix::db::to_value(&self.#key_field)
            }
        }

        impl #ident {
            /// A query on the table (deleted rows left out with soft deletes).
            pub fn query(db: &::tylix::db::Db) -> ::tylix::db::ModelQuery<'_, Self> {
                ::tylix::db::model_ops::query::<Self>(db)
            }
            /// The row with this key.
            pub async fn find(db: &::tylix::db::Db, key: impl ::std::convert::Into<::tylix::db::Value>) -> ::std::result::Result<::std::option::Option<Self>, ::tylix::db::DbError> {
                ::tylix::db::model_ops::find::<Self>(db, key).await
            }
            /// Every row.
            pub async fn all(db: &::tylix::db::Db) -> ::std::result::Result<::std::vec::Vec<Self>, ::tylix::db::DbError> {
                ::tylix::db::model_ops::all::<Self>(db).await
            }
            /// Inserts the fillable fields of `input` (a struct or `row!`),
            /// with timestamps, and returns the stored row.
            pub async fn create(db: &::tylix::db::Db, input: impl ::tylix::serde::Serialize) -> ::std::result::Result<Self, ::tylix::db::DbError> {
                ::tylix::db::model_ops::create::<Self>(db, input).await
            }
            /// Updates the fillable fields of `input` and returns the stored row.
            pub async fn update(&self, db: &::tylix::db::Db, input: impl ::tylix::serde::Serialize) -> ::std::result::Result<Self, ::tylix::db::DbError> {
                ::tylix::db::model_ops::update::<Self>(db, self, input).await
            }
            /// Deletes the row (sets `deleted_at` with soft deletes).
            pub async fn delete(&self, db: &::tylix::db::Db) -> ::std::result::Result<bool, ::tylix::db::DbError> {
                ::tylix::db::model_ops::delete::<Self>(db, self).await
            }
            #soft
            #(#belongs_to)*
            #(#many)*
        }
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn plurals() {
        assert_eq!(super::plural("post"), "posts");
        assert_eq!(super::plural("category"), "categories");
        assert_eq!(super::plural("day"), "days");
        assert_eq!(super::plural("box"), "boxes");
        assert_eq!(super::plural("auth_session"), "auth_sessions");
    }
}
