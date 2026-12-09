package routes

// Posts: the signed-in user's own posts (/api/posts) and the public,
// read-only list (/api/public/posts). The table is the Post feature's
// (database/migrations), migrated by `tylix migrate`.

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/tylix"
)

const excerptLength = 180

func postRoutes(r *tylix.Router) {
	tylix.Get(r, "/api/posts", indexPosts).Auth()
	tylix.Get(r, "/api/posts/:id", showPost).Auth()
	tylix.PostJSON(r, "/api/posts", storePost).Auth()
	tylix.PutJSON(r, "/api/posts/:id", updatePost).Auth()
	tylix.Delete(r, "/api/posts/:id", destroyPost).Auth()
	tylix.Get(r, "/api/public/posts", publicPosts)
	tylix.Get(r, "/api/public/posts/:id", publicPost)
}

// Post is a row of the posts table.
type Post struct {
	ID         int64   `json:"id"`
	Title      string  `json:"title"`
	Body       string  `json:"body"`
	CoverImage *string `json:"cover_image"`
	UserID     int64   `json:"user_id"`
	CreatedAt  string  `json:"created_at"`
	UpdatedAt  string  `json:"updated_at"`
}

// PostInput is what the post form sends to create or edit a post.
type PostInput struct {
	Title      string  `json:"title"`
	Body       string  `json:"body"`
	CoverImage *string `json:"cover_image"`
}

// PublicPost is a post as anyone may see it: no owner id, the author's name.
type PublicPost struct {
	ID         int64   `json:"id"`
	Title      string  `json:"title"`
	Excerpt    string  `json:"excerpt,omitempty"`
	Body       string  `json:"body,omitempty"`
	CoverImage *string `json:"cover_image"`
	Author     string  `json:"author"`
	CreatedAt  string  `json:"created_at"`
}

func userID(c *tylix.Ctx) int64 {
	id, _ := db.Int64(c.User().UserID)
	return id
}

// Only a path the upload route produced (/uploads/<32 hex>.<ext>), never
// an arbitrary URL.
var coverPath = regexp.MustCompile(`^/uploads/[0-9a-f]{32}\.(png|jpg|webp|gif)$`)

// The rules the post form uses (the same messages as the Node validator).
func validatePost(in PostInput) (cover any, err error) {
	invalid := &tylix.ValidationError{Errors: ordered.New()}
	switch {
	case in.Title == "":
		invalid.Add("title", "Give the post a title.")
	case len(utf16.Encode([]rune(in.Title))) > 200:
		invalid.Add("title", "This field must be at most 200 characters.")
	}
	if in.Body == "" {
		invalid.Add("body", "Write something in the post.")
	}
	if invalid.Errors.Len() > 0 {
		return nil, invalid
	}
	if in.CoverImage == nil || *in.CoverImage == "" {
		return nil, nil
	}
	if !coverPath.MatchString(*in.CoverImage) {
		return nil, tylix.Invalid("cover_image", "Invalid cover image.")
	}
	return *in.CoverImage, nil
}

// Deletes an uploaded cover. Only paths validatePost accepts are touched.
func removeCover(cover *string) {
	if cover != nil && coverPath.MatchString(*cover) {
		_ = os.Remove(filepath.Join("public", filepath.FromSlash(strings.TrimPrefix(*cover, "/"))))
	}
}

func findOwn(c *tylix.Ctx, action string) (Post, error) {
	id, err := c.ParamInt64("id")
	if err != nil {
		return Post{}, tylix.Abort(404, "Post not found.")
	}
	row, err := c.DB().Table("posts").Where("id", id).First(c.Context())
	if err != nil {
		return Post{}, err
	}
	if row == nil {
		return Post{}, tylix.Abort(404, "Post not found.")
	}
	post, err := db.Decode[Post](row)
	if err != nil {
		return Post{}, err
	}
	if post.UserID != userID(c) {
		return Post{}, tylix.Abort(403, "You don't have permission to "+action+" this post.")
	}
	return post, nil
}

func indexPosts(c *tylix.Ctx) ([]Post, error) {
	rows, err := c.DB().Table("posts").Where("user_id", userID(c)).OrderBy("created_at", db.Desc).Get(c.Context())
	if err != nil {
		return nil, err
	}
	return db.DecodeAll[Post](rows)
}

func showPost(c *tylix.Ctx) (Post, error) {
	return findOwn(c, "view")
}

func storePost(c *tylix.Ctx, in PostInput) (Post, error) {
	cover, err := validatePost(in)
	if err != nil {
		return Post{}, err
	}
	row, err := c.DB().Table("posts").Create(c.Context(), ordered.New(
		"title", in.Title, "body", in.Body, "cover_image", cover, "user_id", userID(c),
	))
	if err != nil {
		return Post{}, err
	}
	c.Status(201)
	return db.Decode[Post](row)
}

func updatePost(c *tylix.Ctx, in PostInput) (Post, error) {
	post, err := findOwn(c, "edit")
	if err != nil {
		return Post{}, err
	}
	cover, err := validatePost(in)
	if err != nil {
		return Post{}, err
	}
	posts := c.DB().Table("posts").Where("id", post.ID)
	if _, err := posts.TouchUpdate(c.Context(), ordered.New("title", in.Title, "body", in.Body, "cover_image", cover)); err != nil {
		return Post{}, err
	}
	if post.CoverImage != nil && (cover == nil || cover != any(*post.CoverImage)) {
		removeCover(post.CoverImage)
	}
	row, err := c.DB().Table("posts").Where("id", post.ID).First(c.Context())
	if err != nil {
		return Post{}, err
	}
	if row == nil {
		return Post{}, tylix.Abort(404, "Post not found.")
	}
	return db.Decode[Post](row)
}

func destroyPost(c *tylix.Ctx) (*tylix.Reply, error) {
	post, err := findOwn(c, "delete")
	if err != nil {
		return nil, err
	}
	if _, err := c.DB().Table("posts").Where("id", post.ID).Delete(c.Context()); err != nil {
		return nil, err
	}
	removeCover(post.CoverImage)
	return tylix.NoContent(), nil
}

func authorName(c *tylix.Ctx, id int64) string {
	user, err := c.DB().Table("users").Where("id", id).First(c.Context())
	if err != nil || user == nil {
		return "Anonymous"
	}
	if name, ok := user.Get("name"); ok {
		if s, ok := name.(string); ok && s != "" {
			return s
		}
	}
	return "Anonymous"
}

// ?q= searches titles and bodies.
func publicPosts(c *tylix.Ctx) ([]PublicPost, error) {
	var rows []db.Row
	var err error
	if q := strings.TrimSpace(c.Query("q")); q == "" {
		rows, err = c.DB().Table("posts").Get(c.Context())
	} else {
		pattern := "%" + q + "%"
		rows, err = c.DB().All(c.Context(), "SELECT * FROM posts WHERE title LIKE ? OR body LIKE ? LIMIT 100", pattern, pattern)
	}
	if err != nil {
		return nil, err
	}
	posts, err := db.DecodeAll[Post](rows)
	if err != nil {
		return nil, err
	}
	slices.SortStableFunc(posts, func(a, b Post) int { return strings.Compare(b.CreatedAt, a.CreatedAt) })
	out := make([]PublicPost, 0, len(posts))
	for _, p := range posts {
		excerpt := p.Body
		if runes := []rune(p.Body); len(runes) > excerptLength {
			excerpt = strings.TrimRight(string(runes[:excerptLength]), " \t\r\n") + "…"
		}
		out = append(out, PublicPost{
			ID: p.ID, Title: p.Title, Excerpt: excerpt, CoverImage: p.CoverImage,
			Author: authorName(c, p.UserID), CreatedAt: p.CreatedAt,
		})
	}
	return out, nil
}

func publicPost(c *tylix.Ctx) (PublicPost, error) {
	id, err := c.ParamInt64("id")
	if err != nil {
		return PublicPost{}, tylix.Abort(404, "Post not found.")
	}
	row, err := c.DB().Table("posts").Where("id", id).First(c.Context())
	if err != nil {
		return PublicPost{}, err
	}
	if row == nil {
		return PublicPost{}, tylix.Abort(404, "Post not found.")
	}
	p, err := db.Decode[Post](row)
	if err != nil {
		return PublicPost{}, err
	}
	return PublicPost{
		ID: p.ID, Title: p.Title, Body: p.Body, CoverImage: p.CoverImage,
		Author: authorName(c, p.UserID), CreatedAt: p.CreatedAt,
	}, nil
}
