use axum::handler::Handler;
use axum::routing::{MethodRouter, delete, get, patch, post, put};

/// The app's routes, written as in Node (`/posts/:id`). The first route
/// for a method and path is the one used; registering the same method and
/// path twice is a mistake and panics at startup.
///
/// ```ignore
/// r.get("/api/posts/:id", show);
/// r.post("/api/posts", create);
/// ```
#[derive(Default)]
pub struct Router {
    pub(crate) inner: axum::Router,
    /// The paths registered with [`Router::get`] (a hosted frontend's
    /// session needs to know whether `GET /api/me` is there).
    pub(crate) gets: Vec<String>,
}

/// `/posts/:id` as axum writes it (`/posts/{id}`).
pub(crate) fn axum_path(path: &str) -> String {
    path.split('/')
        .map(|s| match s.strip_prefix(':') {
            Some(name) => format!("{{{name}}}"),
            None => s.to_string(),
        })
        .collect::<Vec<_>>()
        .join("/")
}

impl Router {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a method router for `path` (written as in Node: `/posts/:id`).
    pub fn route(&mut self, path: &str, route: MethodRouter) -> &mut Self {
        self.add(path, route)
    }

    fn add(&mut self, path: &str, route: MethodRouter) -> &mut Self {
        let inner = std::mem::take(&mut self.inner);
        self.inner = inner.route(&axum_path(path), route);
        self
    }

    pub fn get<H: Handler<T, ()>, T: 'static>(&mut self, path: &str, handler: H) -> &mut Self {
        self.gets.push(path.to_string());
        self.add(path, get(handler))
    }

    pub fn post<H: Handler<T, ()>, T: 'static>(&mut self, path: &str, handler: H) -> &mut Self {
        self.add(path, post(handler))
    }

    pub fn put<H: Handler<T, ()>, T: 'static>(&mut self, path: &str, handler: H) -> &mut Self {
        self.add(path, put(handler))
    }

    pub fn patch<H: Handler<T, ()>, T: 'static>(&mut self, path: &str, handler: H) -> &mut Self {
        self.add(path, patch(handler))
    }

    pub fn delete<H: Handler<T, ()>, T: 'static>(&mut self, path: &str, handler: H) -> &mut Self {
        self.add(path, delete(handler))
    }

    /// Adds every route of `other`.
    pub fn absorb(&mut self, other: Router) -> &mut Self {
        self.gets.extend(other.gets);
        self.merge(other.inner)
    }

    /// Adds routes written for axum directly.
    pub fn merge(&mut self, other: axum::Router) -> &mut Self {
        let inner = std::mem::take(&mut self.inner);
        self.inner = inner.merge(other);
        self
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn params_become_axum_captures() {
        assert_eq!(
            super::axum_path("/posts/:id/comments/:cid"),
            "/posts/{id}/comments/{cid}"
        );
        assert_eq!(super::axum_path("/"), "/");
    }
}
