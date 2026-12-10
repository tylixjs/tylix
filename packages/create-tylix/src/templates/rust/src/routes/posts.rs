//! Posts: the signed-in user's own posts (/api/posts) and the public,
//! read-only list (/api/public/posts). The table is the Post feature's
//! (database/migrations), migrated by `tylix migrate`.

use tylix::prelude::*;

const EXCERPT_LENGTH: usize = 180;

pub fn routes(r: &mut Router) {
    r.get("/api/posts", index);
    r.get("/api/posts/:id", show);
    r.post("/api/posts", store);
    r.put("/api/posts/:id", update);
    r.delete("/api/posts/:id", destroy);
    r.get("/api/public/posts", public_index);
    r.get("/api/public/posts/:id", public_show);
}

/// A row of the posts table.
#[derive(Serialize, Deserialize, Api)]
pub struct Post {
    id: i64,
    title: String,
    body: String,
    cover_image: Option<String>,
    user_id: i64,
    created_at: String,
    updated_at: String,
}

/// What a form sends to create or edit a post. (Documents the body for
/// the typed client; validate() checks the JSON as the form rules say.)
#[allow(dead_code)]
#[derive(Deserialize, Api)]
pub struct PostInput {
    title: String,
    body: String,
    #[serde(default)]
    cover_image: Option<String>,
}

/// A post as anyone may see it: no owner id, the author's name.
#[derive(Serialize, Api)]
pub struct PublicPost {
    id: i64,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    excerpt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    cover_image: Option<String>,
    author: String,
    created_at: String,
}

#[derive(Deserialize)]
pub struct Search {
    q: Option<String>,
}

fn user_id(user: &AuthUser) -> i64 {
    user.user_id.as_i64().unwrap_or_default()
}

// Only a path UploadController produced (/uploads/<32 hex>.<ext>), never
// an arbitrary URL.
fn clean_cover(value: &Value) -> Result<Option<String>, Error> {
    let text = match value {
        Value::Null => return Ok(None),
        Value::String(s) if s.is_empty() => return Ok(None),
        Value::String(s) => s.as_str(),
        _ => return Err(Error::validation([("cover_image", "Invalid cover image.")])),
    };
    let valid = text
        .strip_prefix("/uploads/")
        .and_then(|name| name.split_once('.'))
        .is_some_and(|(hex, ext)| {
            hex.len() == 32
                && hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && ["png", "jpg", "webp", "gif"].contains(&ext)
        });
    if valid {
        Ok(Some(text.to_string()))
    } else {
        Err(Error::validation([("cover_image", "Invalid cover image.")]))
    }
}

// Deletes an uploaded cover. Only paths clean_cover accepts are touched.
fn remove_cover(cover: Option<&str>) {
    if let Some(cover) = cover
        && clean_cover(&json!(cover)).ok().flatten().is_some()
    {
        let _ = std::fs::remove_file(format!("public{cover}"));
    }
}

// The rules the post form uses (app/validators/PostValidator).
fn validate(body: &Value) -> Result<(String, String, Option<String>), Error> {
    let mut errors = Vec::new();
    let title = &body["title"];
    match title {
        Value::Null => errors.push(("title", "Give the post a title.")),
        Value::String(s) if s.is_empty() => errors.push(("title", "Give the post a title.")),
        Value::String(s) if s.encode_utf16().count() > 200 => {
            errors.push(("title", "This field must be at most 200 characters."))
        }
        Value::String(_) => {}
        _ => errors.push(("title", "This field must be a string.")),
    }
    match &body["body"] {
        Value::Null => errors.push(("body", "Write something in the post.")),
        Value::String(s) if s.is_empty() => errors.push(("body", "Write something in the post.")),
        Value::String(_) => {}
        _ => errors.push(("body", "This field must be a string.")),
    }
    if !errors.is_empty() {
        return Err(Error::validation(errors));
    }
    let cover = clean_cover(&body["cover_image"])?;
    Ok((
        title.as_str().unwrap_or_default().to_string(),
        body["body"].as_str().unwrap_or_default().to_string(),
        cover,
    ))
}

async fn find_own(ctx: &Ctx, user: &AuthUser, id: i64, action: &str) -> Result<Post, Error> {
    let post: Option<Post> = ctx.db()?.table("posts").where_eq("id", id).first_as().await?;
    let Some(post) = post else {
        return Err(Error::json(404, json!({ "error": "Post not found." })));
    };
    if post.user_id != user_id(user) {
        let message = format!("You don't have permission to {action} this post.");
        return Err(Error::json(403, json!({ "error": message })));
    }
    Ok(post)
}

async fn index(ctx: Ctx, user: AuthUser) -> Result<Json<Vec<Post>>, Error> {
    let posts = ctx
        .db()?
        .table("posts")
        .where_eq("user_id", user_id(&user))
        .order_by("created_at", Direction::Desc)
        .order_by("id", Direction::Desc)
        .get_as()
        .await?;
    Ok(Json(posts))
}

async fn show(ctx: Ctx, user: AuthUser, Path(id): Path<i64>) -> Result<Json<Post>, Error> {
    Ok(Json(find_own(&ctx, &user, id, "view").await?))
}

async fn store(ctx: Ctx, user: AuthUser, body: Body<PostInput>) -> Result<(StatusCode, Json<Post>), Error> {
    let (title, text, cover) = validate(&body)?;
    let row = ctx
        .db()?
        .table("posts")
        .create(row! {
            "title" => title,
            "body" => text,
            "cover_image" => cover,
            "user_id" => user_id(&user),
        })
        .await?;
    Ok((StatusCode::CREATED, Json(from_row(row)?)))
}

async fn update(ctx: Ctx, user: AuthUser, Path(id): Path<i64>, body: Body<PostInput>) -> Result<Json<Post>, Error> {
    let post = find_own(&ctx, &user, id, "edit").await?;
    let (title, text, cover) = validate(&body)?;
    let db = ctx.db()?;
    db.table("posts")
        .where_eq("id", post.id)
        .touch_update(row! { "title" => title, "body" => text, "cover_image" => cover.clone() })
        .await?;
    if post.cover_image.is_some() && post.cover_image != cover {
        remove_cover(post.cover_image.as_deref());
    }
    let updated = db.table("posts").where_eq("id", post.id).first_as().await?;
    updated
        .map(Json)
        .ok_or_else(|| Error::json(404, json!({ "error": "Post not found." })))
}

async fn destroy(ctx: Ctx, user: AuthUser, Path(id): Path<i64>) -> Result<StatusCode, Error> {
    let post = find_own(&ctx, &user, id, "delete").await?;
    ctx.db()?.table("posts").where_eq("id", post.id).delete().await?;
    remove_cover(post.cover_image.as_deref());
    Ok(StatusCode::NO_CONTENT)
}

async fn author_name(ctx: &Ctx, user_id: i64) -> String {
    let Ok(db) = ctx.db() else { return "Anonymous".into() };
    match db.table("users").where_eq("id", user_id).first().await {
        Ok(Some(user)) => user
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("Anonymous")
            .to_string(),
        _ => "Anonymous".into(),
    }
}

// ?q= searches titles and bodies.
async fn public_index(ctx: Ctx, Query(search): Query<Search>) -> Result<Json<Vec<PublicPost>>, Error> {
    let db = ctx.db()?;
    let q = search.q.unwrap_or_default().trim().to_string();
    let rows = if q.is_empty() {
        db.table("posts").get().await?
    } else {
        let pattern = format!("%{q}%");
        db.all(
            "SELECT * FROM posts WHERE title LIKE ? OR body LIKE ? LIMIT 100",
            &[json!(pattern), json!(pattern)],
        )
        .await?
    };
    let mut posts: Vec<Post> = rows.into_iter().map(from_row).collect::<Result<_, _>>()?;
    posts.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let mut out = Vec::new();
    for post in posts {
        let excerpt = if post.body.chars().count() > EXCERPT_LENGTH {
            let cut: String = post.body.chars().take(EXCERPT_LENGTH).collect();
            format!("{}…", cut.trim_end())
        } else {
            post.body.clone()
        };
        out.push(PublicPost {
            id: post.id,
            title: post.title,
            excerpt: Some(excerpt),
            body: None,
            cover_image: post.cover_image,
            author: author_name(&ctx, post.user_id).await,
            created_at: post.created_at,
        });
    }
    Ok(Json(out))
}

async fn public_show(ctx: Ctx, Path(id): Path<i64>) -> Result<Json<PublicPost>, Error> {
    let post: Option<Post> = ctx.db()?.table("posts").where_eq("id", id).first_as().await?;
    let Some(post) = post else {
        return Err(Error::json(404, json!({ "error": "Post not found." })));
    };
    Ok(Json(PublicPost {
        id: post.id,
        title: post.title,
        excerpt: None,
        body: Some(post.body),
        cover_image: post.cover_image,
        author: author_name(&ctx, post.user_id).await,
        created_at: post.created_at,
    }))
}
