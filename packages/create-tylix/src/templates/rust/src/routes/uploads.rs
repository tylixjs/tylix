//! POST /api/uploads: a cover image for a post (`multipart/form-data`, the
//! field "image"). Saved under a random name: to public/uploads, or to a
//! bucket with STORAGE_DRIVER=s3 in .env.

use tylix::prelude::*;

pub fn routes(r: &mut Router) {
    // The type is checked by the file's bytes. No SVG: it can carry scripts.
    r.post("/api/uploads", store).auth().upload(
        UploadRules::new()
            .max_bytes(2 << 20)
            .max_files(1)
            .types(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    );
}

#[derive(Serialize, Api)]
pub struct Uploaded {
    url: String,
}

async fn store(ctx: Ctx, upload: Upload) -> Result<(StatusCode, Json<Uploaded>), Error> {
    let image = upload
        .file("image")
        .ok_or_else(|| Error::validation([("image", "Choose an image.")]))?;
    let stored = image.store(&ctx, "images").await?;
    Ok((StatusCode::CREATED, Json(Uploaded { url: stored.url })))
}
