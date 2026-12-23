//! End-to-end types: what each Rust route takes and returns, in
//! TypeScript, for the app's typed API client (`app/types/api.d.ts`, the
//! file `tylix routes:types` writes for Node routes too).
//!
//! Routes registered on [`Router`] describe themselves from their handler's
//! signature: an [`AuthUser`] argument marks the route as signed-in only,
//! an `axum::Json<T>` argument is the request body, and a `Json<T>` (or
//! `Result<Json<T>, _>`) return is the response. `T` derives
//! [`Api`](crate::Api) (or is a std type, `serde_json::Value`, a `Row`, ...).
//!
//! The app binary prints the description when started with
//! `TYLIX_DESCRIBE=1`; `tylix dev`, `tylix build` and `tylix routes:types`
//! read it.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::future::Future;

use axum::Extension;
use axum::extract::{Path, Query};
use axum::handler::Handler;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{Html, Redirect, Response};
use serde_json::{Value, json};
use tylix_http::{JsonBody, RawBody, RequestInfo};

use crate::{AuthUser, Ctx};

/// Named TypeScript declarations (`export interface Post {...}`) the
/// described routes refer to, by name.
#[derive(Debug, Default, Clone)]
pub struct Definitions {
    map: BTreeMap<String, String>,
}

impl Definitions {
    /// Declares `name` once (`make` writes the declaration) and returns
    /// the name to use in a type. Recursive types work: a type that refers
    /// to itself sees the name already taken.
    pub fn define(&mut self, name: &str, make: impl FnOnce(&mut Self) -> String) -> String {
        if !self.map.contains_key(name) {
            self.map.insert(name.to_string(), String::new());
            let text = make(self);
            self.map.insert(name.to_string(), text);
        }
        name.to_string()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &str)> {
        self.map.iter().map(|(k, v)| (k.as_str(), v.as_str()))
    }
}

/// A Rust type's TypeScript type. Derive it with `#[derive(Api)]`.
#[diagnostic::on_unimplemented(
    message = "`{Self}` has no TypeScript type for the typed API client",
    label = "add #[derive(Api)] to `{Self}`",
    note = "or register the route with `r.untyped()` to leave its types out of app/types/api.d.ts"
)]
pub trait TsType {
    fn ts(defs: &mut Definitions) -> String;
}

macro_rules! ts_as {
    ($ts:literal: $($t:ty),*) => {
        $(impl TsType for $t {
            fn ts(_: &mut Definitions) -> String {
                $ts.into()
            }
        })*
    };
}
ts_as!("string": String, str, char);
ts_as!("number": i8, i16, i32, i64, i128, isize, u8, u16, u32, u64, u128, usize, f32, f64);
ts_as!("boolean": bool);
ts_as!("null": ());
ts_as!("unknown": Value);
ts_as!("Record<string, unknown>": serde_json::Map<String, Value>);

fn list(item: String) -> String {
    if item.contains(' ') {
        format!("({item})[]")
    } else {
        format!("{item}[]")
    }
}

impl<T: TsType> TsType for Option<T> {
    fn ts(defs: &mut Definitions) -> String {
        format!("{} | null", T::ts(defs))
    }
}

macro_rules! ts_list {
    ($($t:ident),*) => {
        $(impl<T: TsType> TsType for $t<T> {
            fn ts(defs: &mut Definitions) -> String {
                list(T::ts(defs))
            }
        })*
    };
}
ts_list!(Vec, VecDeque, BTreeSet);

impl<T: TsType, S> TsType for HashSet<T, S> {
    fn ts(defs: &mut Definitions) -> String {
        list(T::ts(defs))
    }
}

impl<T: TsType> TsType for [T] {
    fn ts(defs: &mut Definitions) -> String {
        list(T::ts(defs))
    }
}

impl<T: TsType, const N: usize> TsType for [T; N] {
    fn ts(defs: &mut Definitions) -> String {
        list(T::ts(defs))
    }
}

impl<K, V: TsType, S> TsType for HashMap<K, V, S> {
    fn ts(defs: &mut Definitions) -> String {
        format!("Record<string, {}>", V::ts(defs))
    }
}

impl<K, V: TsType> TsType for BTreeMap<K, V> {
    fn ts(defs: &mut Definitions) -> String {
        format!("Record<string, {}>", V::ts(defs))
    }
}

macro_rules! ts_wrapper {
    ($($t:ty),*) => {
        $(impl<T: TsType + ?Sized> TsType for $t {
            fn ts(defs: &mut Definitions) -> String {
                T::ts(defs)
            }
        })*
    };
}
ts_wrapper!(Box<T>, std::sync::Arc<T>, std::rc::Rc<T>, &T);

impl<T: TsType + ToOwned + ?Sized> TsType for std::borrow::Cow<'_, T> {
    fn ts(defs: &mut Definitions) -> String {
        T::ts(defs)
    }
}

macro_rules! ts_tuple {
    ($($t:ident),+) => {
        impl<$($t: TsType),+> TsType for ($($t,)+) {
            fn ts(defs: &mut Definitions) -> String {
                let parts: Vec<String> = vec![$($t::ts(defs)),+];
                format!("[{}]", parts.join(", "))
            }
        }
    };
}
ts_tuple!(A);
ts_tuple!(A, B);
ts_tuple!(A, B, C);
ts_tuple!(A, B, C, D);

// ---- Handlers ----------------------------------------------------------------

/// What a handler's signature says about its route.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Signature {
    /// Signed-in users only (an [`AuthUser`] argument).
    pub auth: bool,
    /// The JSON request body's type.
    pub body: Option<String>,
    /// The JSON response's type (`None`: unknown).
    pub response: Option<String>,
    /// The body's rules (a [`crate::validate::Valid`] argument), as
    /// [`crate::validate::describe_rules`] writes them.
    pub validation: Option<Value>,
}

/// An argument a described handler may take.
pub trait ApiArg {
    fn describe(_signature: &mut Signature, _defs: &mut Definitions) {}
}

impl ApiArg for AuthUser {
    fn describe(signature: &mut Signature, _: &mut Definitions) {
        signature.auth = true;
    }
}

impl<T: TsType> ApiArg for axum::Json<T> {
    fn describe(signature: &mut Signature, defs: &mut Definitions) {
        signature.body = Some(T::ts(defs));
    }
}

impl ApiArg for JsonBody {
    fn describe(signature: &mut Signature, _: &mut Definitions) {
        signature.body = Some("Record<string, unknown>".into());
    }
}

/// The JSON request body, as [`JsonBody`] gives it (`{}` when there is
/// none, never a rejection), documented as `T` for the typed client.
/// Validate it yourself and answer `422` the Tylix way:
///
/// ```ignore
/// async fn store(body: Body<NewPost>) -> Result<Json<Post>, Error> {
///     let title = body["title"].as_str().unwrap_or_default();
///     ...
/// }
/// ```
pub struct Body<T> {
    pub json: Value,
    _type: std::marker::PhantomData<fn() -> T>,
}

impl<T> std::ops::Deref for Body<T> {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.json
    }
}

impl<T> Body<T> {
    /// The body read into `T` (`None` when it doesn't fit).
    pub fn parse(&self) -> Option<T>
    where
        T: serde::de::DeserializeOwned,
    {
        serde_json::from_value(self.json.clone()).ok()
    }
}

impl<S: Send + Sync, T> axum::extract::FromRequestParts<S> for Body<T> {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut axum::http::request::Parts, state: &S) -> Result<Self, Self::Rejection> {
        let JsonBody(json) = JsonBody::from_request_parts(parts, state).await?;
        Ok(Self {
            json,
            _type: std::marker::PhantomData,
        })
    }
}

impl<T: TsType> ApiArg for Body<T> {
    fn describe(signature: &mut Signature, defs: &mut Definitions) {
        signature.body = Some(T::ts(defs));
    }
}

impl ApiArg for Ctx {}
impl ApiArg for RequestInfo {}
impl ApiArg for RawBody {}
impl ApiArg for crate::Upload {}
impl ApiArg for HeaderMap {}
impl ApiArg for Method {}
impl ApiArg for Uri {}
impl<T> ApiArg for Path<T> {}
impl<T> ApiArg for Query<T> {}
impl<T> ApiArg for Extension<T> {}

/// A response a described handler may return.
pub trait ApiResponse {
    fn response(_defs: &mut Definitions) -> Option<String> {
        None
    }
}

impl<T: TsType> ApiResponse for axum::Json<T> {
    fn response(defs: &mut Definitions) -> Option<String> {
        Some(T::ts(defs))
    }
}

impl<R: ApiResponse, E> ApiResponse for Result<R, E> {
    fn response(defs: &mut Definitions) -> Option<String> {
        R::response(defs)
    }
}

impl<R: ApiResponse> ApiResponse for (StatusCode, R) {
    fn response(defs: &mut Definitions) -> Option<String> {
        R::response(defs)
    }
}

impl ApiResponse for () {}
impl ApiResponse for StatusCode {}
impl ApiResponse for Response {}
impl ApiResponse for Redirect {}
impl ApiResponse for String {}
impl ApiResponse for &'static str {}
impl<T> ApiResponse for Html<T> {}

/// Implemented for every `async fn` handler whose arguments are
/// [`ApiArg`]s and whose return is an [`ApiResponse`].
#[diagnostic::on_unimplemented(
    message = "this handler can't describe its route for the typed API client",
    note = "every argument must be an extractor Tylix knows (Ctx, AuthUser, Path, Query, Json<T>, Body<T>, Valid<T>, ...) and every Json<T>/Body<T>/Valid<T> type needs #[derive(Api)]",
    note = "or register it with `r.untyped().post(path, handler)`"
)]
pub trait Describe<Args> {
    fn describe(defs: &mut Definitions) -> Signature;
}

macro_rules! describe_fn {
    ($($a:ident),*) => {
        impl<F, Fut, R, $($a,)*> Describe<($($a,)*)> for F
        where
            F: Fn($($a),*) -> Fut,
            Fut: Future<Output = R>,
            R: ApiResponse,
            $($a: ApiArg,)*
        {
            #[allow(unused_mut)]
            fn describe(defs: &mut Definitions) -> Signature {
                let mut signature = Signature::default();
                $($a::describe(&mut signature, defs);)*
                signature.response = R::response(defs);
                signature
            }
        }
    };
}
describe_fn!();
describe_fn!(A1);
describe_fn!(A1, A2);
describe_fn!(A1, A2, A3);
describe_fn!(A1, A2, A3, A4);
describe_fn!(A1, A2, A3, A4, A5);
describe_fn!(A1, A2, A3, A4, A5, A6);
describe_fn!(A1, A2, A3, A4, A5, A6, A7);
describe_fn!(A1, A2, A3, A4, A5, A6, A7, A8);

/// One described route.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteDoc {
    pub method: &'static str,
    pub pattern: String,
    pub signature: Signature,
    /// The permission `.permission()` requires.
    pub permission: Option<String>,
    /// What `.upload()` accepts.
    pub upload: Option<Value>,
}

/// A route waiting for its guards (`.auth()`, `.permission()`), turned
/// into an axum route when the app is built.
pub(crate) struct Pending {
    path: String,
    route: axum::routing::MethodRouter,
    auth: bool,
    permissions: Vec<String>,
    upload: Option<crate::UploadRules>,
}

/// The app's routes, written as in Node (`/posts/:id`), each describing
/// its types for the typed client.
///
/// ```ignore
/// pub fn routes(r: &mut Router) {
///     r.get("/api/posts", index);
///     r.post("/api/posts", store);
/// }
/// ```
#[derive(Default)]
pub struct Router {
    pub(crate) http: tylix_http::Router,
    pub(crate) docs: Vec<RouteDoc>,
    pub(crate) defs: Definitions,
    pending: Vec<Pending>,
}

/// A route just registered: add guards to it, or register the next one.
///
/// ```ignore
/// r.get("/api/posts", index);
/// r.post("/api/posts", store).auth();
/// r.delete("/api/posts/:id", destroy).permission("posts.delete");
/// ```
pub struct Route<'r> {
    router: &'r mut Router,
    index: usize,
}

macro_rules! route_method {
    ($name:ident) => {
        pub fn $name<H, T, D>(self, path: &str, handler: H) -> Route<'r>
        where
            H: Handler<T, ()> + Describe<D>,
            T: 'static,
        {
            self.router.$name(path, handler)
        }
    };
}

impl<'r> Route<'r> {
    /// Signed-in users only: `401` without a valid session, as `.auth()`
    /// (requireAuth) does in Node. The handler can still take
    /// [`AuthUser`] to know who it is.
    pub fn auth(self) -> Self {
        self.router.pending[self.index].auth = true;
        self.router.docs[self.index].signature.auth = true;
        self
    }

    /// Signed-in users with this permission only (`posts.create`,
    /// wildcards and denies as in `@tylix/permissions`): `401` without a
    /// session, `403 { error, required }` without the permission.
    pub fn permission(self, permission: &str) -> Self {
        let route = &mut self.router.pending[self.index];
        route.auth = true;
        route.permissions.push(permission.to_string());
        let doc = &mut self.router.docs[self.index];
        doc.signature.auth = true;
        doc.permission = Some(match doc.permission.take() {
            Some(p) => format!("{p} + {permission}"),
            None => permission.to_string(),
        });
        self
    }

    /// Takes files (`multipart/form-data`): the handler gets them as an
    /// [`crate::Upload`], and the text fields as its body. They are read
    /// once the route's guards let the request through: `.auth()`, or an
    /// [`AuthUser`] argument, counts as one.
    pub fn upload(self, rules: crate::UploadRules) -> Self {
        self.router.docs[self.index].upload = Some(rules.describe());
        self.router.pending[self.index].upload = Some(rules);
        self
    }

    route_method!(get);
    route_method!(post);
    route_method!(put);
    route_method!(patch);
    route_method!(delete);
}

macro_rules! method {
    ($name:ident, $method:literal, $axum:ident) => {
        pub fn $name<H, T, D>(&mut self, path: &str, handler: H) -> Route<'_>
        where
            H: Handler<T, ()> + Describe<D>,
            T: 'static,
        {
            let signature = <H as Describe<D>>::describe(&mut self.defs);
            self.docs.push(RouteDoc {
                method: $method,
                pattern: path.to_string(),
                signature,
                permission: None,
                upload: None,
            });
            self.pending.push(Pending {
                path: path.to_string(),
                route: axum::routing::$axum(handler),
                auth: false,
                permissions: Vec::new(),
                upload: None,
            });
            let index = self.pending.len() - 1;
            Route { router: self, index }
        }
    };
}

impl Router {
    pub fn new() -> Self {
        Self::default()
    }

    method!(get, "GET", get);
    method!(post, "POST", post);
    method!(put, "PUT", put);
    method!(patch, "PATCH", patch);
    method!(delete, "DELETE", delete);

    /// The routes as the HTTP server takes them, guards applied.
    pub(crate) fn into_http(mut self) -> tylix_http::Router {
        for (p, doc) in self.pending.drain(..).zip(&self.docs) {
            let mut route = p.route;
            // Layers wrap outward: the auth check runs first, then the
            // permission check, then the files are read, then the handler
            // runs.
            let mut auth = p.auth;
            if let Some(rules) = p.upload {
                let rules = std::sync::Arc::new(rules);
                route = route.route_layer(axum::middleware::from_fn(move |req, next| {
                    crate::upload::read_upload(req, next, rules.clone())
                }));
                auth |= doc.signature.auth;
                if let Ok(method) = doc.method.parse() {
                    self.http.reads_multipart(method, &p.path);
                }
            }
            for permission in p.permissions.into_iter().rev() {
                let permission: std::sync::Arc<str> = permission.into();
                route = route.route_layer(axum::middleware::from_fn(move |req, next| {
                    crate::auth::require_permission(req, next, permission.clone())
                }));
            }
            if auth {
                route = route.route_layer(axum::middleware::from_fn(crate::auth::require_auth));
            }
            self.http.route(&p.path, route);
        }
        self.http
    }

    /// Routes the typed client doesn't describe (any axum handler); their
    /// data is `unknown` in the client.
    pub fn untyped(&mut self) -> &mut tylix_http::Router {
        &mut self.http
    }

    /// Records a route registered some other way (the built-in auth
    /// routes), so the client lists it.
    pub(crate) fn document(&mut self, method: &'static str, pattern: &str, auth: bool) {
        self.docs.push(RouteDoc {
            method,
            pattern: pattern.into(),
            signature: Signature {
                auth,
                ..Signature::default()
            },
            permission: None,
            upload: None,
        });
    }

    pub fn docs(&self) -> &[RouteDoc] {
        &self.docs
    }

    /// The description `TYLIX_DESCRIBE=1` prints: every route with its
    /// types, and the declarations they use.
    pub fn describe(&self) -> Value {
        let routes: Vec<Value> = self
            .docs
            .iter()
            .map(|d| {
                let mut route = json!({
                    "method": d.method,
                    "pattern": d.pattern,
                    "auth": d.signature.auth,
                    "permission": d.permission,
                    "body": d.signature.body,
                    "response": d.signature.response,
                });
                if let Some(rules) = &d.signature.validation {
                    route["validation"] = rules.clone();
                }
                if let Some(rules) = &d.upload {
                    route["upload"] = rules.clone();
                }
                route
            })
            .collect();
        let definitions: Vec<Value> = self.defs.iter().map(|(_, text)| json!(text)).collect();
        json!({ "version": 1, "backend": "rust", "routes": routes, "definitions": definitions })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Api;

    #[derive(serde::Serialize, Api)]
    #[allow(dead_code)]
    #[serde(rename_all = "camelCase")]
    struct Post {
        id: i64,
        cover_image: Option<String>,
        tags: Vec<String>,
        #[serde(skip)]
        secret: String,
        #[serde(default)]
        draft: bool,
        status: Status,
        #[api(type = "`/uploads/${string}`")]
        path: String,
    }

    #[derive(serde::Serialize, Api)]
    #[allow(dead_code)]
    #[serde(rename_all = "lowercase")]
    enum Status {
        Draft,
        Published,
    }

    #[derive(serde::Deserialize, Api)]
    #[allow(dead_code)]
    struct NewPost {
        title: String,
    }

    async fn show(_: AuthUser, _: Path<i64>) -> Result<axum::Json<Post>, tylix_http::Error> {
        unimplemented!()
    }

    async fn store(_: AuthUser, _: axum::Json<NewPost>) -> (StatusCode, axum::Json<Vec<Post>>) {
        unimplemented!()
    }

    async fn plain() -> StatusCode {
        StatusCode::NO_CONTENT
    }

    #[test]
    fn handlers_describe_their_routes() {
        let mut r = Router::new();
        r.get("/api/posts/:id", show)
            .post("/api/posts", store)
            .delete("/api/x", plain);
        let docs = r.docs();
        assert_eq!(
            docs[0].signature,
            Signature {
                auth: true,
                body: None,
                response: Some("Post".into()),
                validation: None,
            }
        );
        assert_eq!(docs[1].signature.body.as_deref(), Some("NewPost"));
        assert_eq!(docs[1].signature.response.as_deref(), Some("Post[]"));
        assert_eq!(docs[2].signature, Signature::default());
        let defs: Vec<&str> = r.defs.iter().map(|(_, t)| t).collect();
        assert_eq!(
            defs,
            [
                "export interface NewPost {\n  title: string\n}",
                "export interface Post {\n  id: number\n  coverImage: string | null\n  tags: string[]\n  draft?: boolean\n  status: Status\n  path: `/uploads/${string}`\n}",
                "export type Status = \"draft\" | \"published\"",
            ]
        );
    }
}
