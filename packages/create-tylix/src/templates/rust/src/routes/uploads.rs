//! POST /api/uploads: a cover image for a post, sent as a data URL.
//! Saved to public/uploads/<32 hex>.<ext>, which the server serves.

use base64::Engine;
use tylix::prelude::*;

const MAX_BYTES: usize = 2 * 1024 * 1024;

pub fn routes(r: &mut Router) {
    r.post("/api/uploads", store);
}

#[allow(dead_code)]
#[derive(Deserialize, Api)]
pub struct UploadInput {
    /// `data:image/png;base64,...`
    data: String,
}

#[derive(Serialize, Api)]
pub struct Uploaded {
    url: String,
}

// The file really is the image type it claims to be.
fn has_image_signature(mime: &str, buf: &[u8]) -> bool {
    match mime {
        "image/png" => buf.len() > 8 && buf[0] == 0x89 && &buf[1..4] == b"PNG",
        "image/jpeg" => buf.len() > 3 && buf[..3] == [0xff, 0xd8, 0xff],
        "image/gif" => buf.len() > 6 && &buf[..4] == b"GIF8",
        "image/webp" => buf.len() > 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WEBP",
        _ => false,
    }
}

async fn store(_user: AuthUser, body: Body<UploadInput>) -> Result<(StatusCode, Json<Uploaded>), Error> {
    let not_an_image = || Error::validation([("image", "Upload a PNG, JPEG, WebP or GIF image.")]);
    let data = body["data"].as_str().unwrap_or_default();
    let (mime, encoded) = data
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .ok_or_else(not_an_image)?;
    let extension = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => return Err(not_an_image()),
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| not_an_image())?;
    if bytes.len() > MAX_BYTES {
        return Err(Error::json(413, json!({ "error": "Image must be 2 MB or smaller." })));
    }
    if !has_image_signature(mime, &bytes) {
        return Err(Error::validation([("image", "That file isn't a valid image.")]));
    }
    let name = format!("{}.{extension}", tylix::random_hex(16));
    let dir = std::path::Path::new("public").join("uploads");
    std::fs::create_dir_all(&dir)?;
    std::fs::write(dir.join(&name), bytes)?;
    Ok((StatusCode::CREATED, Json(Uploaded { url: format!("/uploads/{name}") })))
}
