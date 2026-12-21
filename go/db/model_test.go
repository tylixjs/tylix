package db

import (
	"testing"
)

type testPost struct {
	Model `table:"tylix_go_posts" softDeletes:"true" fillable:"title,slug,published,score,meta,published_at"`

	ID          int64    `json:"id"`
	Title       string   `json:"title"`
	Slug        string   `json:"slug"`
	Score       *float64 `json:"score"`
	PublishedAt *string  `json:"published_at"`
	DeletedAt   *string  `json:"deleted_at"`
	CreatedAt   string   `json:"created_at"`
	UpdatedAt   string   `json:"updated_at"`
}

type testLink struct {
	Model `table:"tylix_go_links"`

	ID     int64  `json:"id"`
	PostID *int64 `json:"post_id"`
	URL    string `json:"url"`
}

func TestModelInfo(t *testing.T) {
	info := InfoOf[testPost]()
	if info.Table != "tylix_go_posts" || info.Key != "id" || !info.SoftDeletes || !info.Timestamps || len(info.Fillable) != 6 || info.Name != "testPost" {
		t.Errorf("%+v", info)
	}
	type BlogPostTag struct{ Model }
	if InfoOf[BlogPostTag]().Table != "blog_post_tags" {
		t.Error(InfoOf[BlogPostTag]().Table)
	}
	defer func() {
		if recover() == nil {
			t.Error("a struct without Model should panic")
		}
	}()
	InfoOf[struct{ ID int }]()
}

func TestModels(t *testing.T) {
	for name, d := range databases(t) {
		t.Run(name, func(t *testing.T) {
			fresh(t, d, "tylix_go_posts")
			links := "CREATE TABLE " + d.Quote("tylix_go_links") + " (" + d.Quote("id") + " INTEGER PRIMARY KEY, " + d.Quote("post_id") + " INTEGER, " + d.Quote("url") + " TEXT, " + d.Quote("created_at") + " TEXT, " + d.Quote("updated_at") + " TEXT)"
			if d.Dialect().IsMySQL() {
				links = "CREATE TABLE `tylix_go_links` (`id` INT AUTO_INCREMENT PRIMARY KEY, `post_id` INT, `url` VARCHAR(255), `created_at` DATETIME, `updated_at` DATETIME)"
			} else if d.Dialect().IsPostgres() {
				links = `CREATE TABLE "tylix_go_links" ("id" SERIAL PRIMARY KEY, "post_id" INTEGER, "url" TEXT, "created_at" TIMESTAMP, "updated_at" TIMESTAMP)`
			}
			_, _ = d.Run(ctx, "DROP TABLE IF EXISTS "+d.Quote("tylix_go_links"))
			if _, err := d.Run(ctx, links); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _, _ = d.Run(ctx, "DROP TABLE IF EXISTS "+d.Quote("tylix_go_links")) })

			post, err := Create[testPost](ctx, d, Map{"title": "First", "slug": "first", "id": 99, "meta": "{}", "ignored": true})
			if err != nil {
				t.Fatal(err)
			}
			if post.ID != 1 || post.Title != "First" || post.CreatedAt == "" {
				t.Fatalf("id isn't fillable: %+v", post)
			}
			if _, err := Create[testPost](ctx, d, Map{"nope": 1}); err == nil || err.Error() != "Database error: No fillable fields provided for testPost.create()" {
				t.Errorf("nothing fillable: %v", err)
			}
			post, err = Update[testPost](ctx, d, post.ID, Map{"title": "Renamed"})
			if err != nil || post.Title != "Renamed" {
				t.Fatalf("update: %+v %v", post, err)
			}
			if gone, err := Update[testPost](ctx, d, 1234, Map{"title": "x"}); gone != nil || err != nil {
				t.Errorf("update of a missing row: %v %v", gone, err)
			}
			for i := range 4 {
				if _, err := Create[testPost](ctx, d, Map{"title": "P", "slug": "s" + string(rune('0'+i))}); err != nil {
					t.Fatal(err)
				}
			}
			page, err := Models[testPost](d).OrderBy("id", Asc).Paginate(ctx, 2, 2)
			if err != nil || page.Meta != (PageMeta{Page: 2, Limit: 2, Total: 5, TotalPages: 3}) || len(page.Data) != 2 || page.Data[0].Slug != "s1" || page.Data[1].Slug != "s2" {
				t.Fatalf("paginate: %+v %v", page, err)
			}
			if out, _ := Models[testPost](d).Paginate(ctx, 0, 1000); out.Meta.Page != 1 || out.Meta.Limit != 100 {
				t.Errorf("paginate bounds: %+v", out.Meta)
			}
			newest, err := Models[testPost](d).Latest("id").First(ctx)
			if err != nil || newest.Slug != "s3" {
				t.Errorf("latest: %+v %v", newest, err)
			}
			slim, err := Models[testPost](d).Select("id", "slug").Oldest("id").First(ctx)
			if err != nil || slim.ID != 1 || slim.Title != "" || slim.Slug != "first" {
				t.Errorf("select: %+v %v", slim, err)
			}

			// Soft deletes: gone from queries, still in the table, restorable.
			if ok, err := Delete[testPost](ctx, d, post.ID); !ok || err != nil {
				t.Fatalf("delete: %v %v", ok, err)
			}
			if ok, _ := Delete[testPost](ctx, d, post.ID); ok {
				t.Error("deleted twice")
			}
			if found, _ := Find[testPost](ctx, d, 1); found != nil {
				t.Error("a deleted row is found")
			}
			if n, _ := Models[testPost](d).Count(ctx); n != 4 {
				t.Errorf("count %d", n)
			}
			if n, _ := WithTrashed[testPost](d).Count(ctx); n != 5 {
				t.Errorf("withTrashed %d", n)
			}
			if n, _ := OnlyTrashed[testPost](d).Count(ctx); n != 1 {
				t.Errorf("onlyTrashed %d", n)
			}
			if ok, err := Restore[testPost](ctx, d, post.ID); !ok || err != nil {
				t.Fatalf("restore: %v %v", ok, err)
			}
			if found, _ := Find[testPost](ctx, d, 1); found == nil || found.DeletedAt != nil {
				t.Error("restored row missing")
			}
			if ok, _ := ForceDelete[testPost](ctx, d, post.ID); !ok {
				t.Error("force delete")
			}
			if n, _ := WithTrashed[testPost](d).Count(ctx); n != 4 {
				t.Errorf("after force delete %d", n)
			}

			// firstOrCreate, updateOrCreate, updateWhere, destroy.
			a, err := FirstOrCreate[testPost](ctx, d, Map{"slug": "s0"}, Map{"title": "unused"})
			if err != nil || a.Title != "P" {
				t.Errorf("firstOrCreate (found): %+v %v", a, err)
			}
			b, err := FirstOrCreate[testPost](ctx, d, Map{"slug": "new"}, Map{"title": "Made"})
			if err != nil || b.Title != "Made" || b.Slug != "new" {
				t.Errorf("firstOrCreate (made): %+v %v", b, err)
			}
			c, err := UpdateOrCreate[testPost](ctx, d, Map{"slug": "new"}, Map{"title": "Changed"})
			if err != nil || c.ID != b.ID || c.Title != "Changed" {
				t.Errorf("updateOrCreate (update): %+v %v", c, err)
			}
			e, err := UpdateOrCreate[testPost](ctx, d, Map{"slug": "other"}, Map{"title": "Other"})
			if err != nil || e.ID == b.ID || e.Title != "Other" {
				t.Errorf("updateOrCreate (create): %+v %v", e, err)
			}
			if _, err := FirstOrCreate[testPost](ctx, d, Map{}, nil); err == nil {
				t.Error("firstOrCreate without attributes")
			}
			claimed, err := UpdateWhere[testPost](ctx, d, Map{"slug": "other", "title": "Other"}, Map{"title": "Claimed"})
			if err != nil || claimed != 1 {
				t.Errorf("updateWhere: %d %v", claimed, err)
			}
			again, _ := UpdateWhere[testPost](ctx, d, Map{"slug": "other", "title": "Other"}, Map{"title": "Claimed"})
			if again != 0 {
				t.Errorf("updateWhere twice: %d", again)
			}
			if n, err := Destroy[testPost](ctx, d, b.ID, e.ID, 4321); n != 2 || err != nil {
				t.Errorf("destroy: %d %v", n, err)
			}

			// belongsTo, hasMany.
			parent, _ := Find[testPost](ctx, d, a.ID)
			for _, url := range []string{"a", "b"} {
				if _, err := Create[testLink](ctx, d, Map{"post_id": parent.ID, "url": url}); err != nil {
					t.Fatal(err)
				}
			}
			orphan, err := Create[testLink](ctx, d, Map{"url": "c"})
			if err != nil {
				t.Fatal(err)
			}
			kids, err := HasMany[testLink](d, "post_id", parent.ID).OrderBy("url", Desc).Get(ctx)
			if err != nil || len(kids) != 2 || kids[0].URL != "b" {
				t.Errorf("hasMany: %+v %v", kids, err)
			}
			if owner, err := BelongsTo[testPost](ctx, d, kids[0].PostID); err != nil || owner == nil || owner.ID != parent.ID {
				t.Errorf("belongsTo: %+v %v", owner, err)
			}
			if owner, err := BelongsTo[testPost](ctx, d, orphan.PostID); owner != nil || err != nil {
				t.Errorf("belongsTo(nil): %+v %v", owner, err)
			}
			all, err := All[testLink](ctx, d)
			if err != nil || len(all) != 3 {
				t.Errorf("all: %d %v", len(all), err)
			}

			// Eager loading: one query for every parent's children, one
			// for every child's parent; nil keys and repeats left out.
			byPost, err := HasManyIn[testLink](ctx, d, "post_id", []any{parent.ID, parent.ID, int64(987654), nil})
			if err != nil || len(byPost[KeyOf(parent.ID)]) != 2 || len(byPost) != 1 {
				t.Errorf("hasManyIn: %+v %v", byPost, err)
			}
			owners, err := BelongsToIn[testPost](ctx, d, []any{kids[0].PostID, kids[1].PostID, orphan.PostID})
			if err != nil || len(owners) != 1 || owners[KeyOf(kids[0].PostID)].ID != parent.ID {
				t.Errorf("belongsToIn: %+v %v", owners, err)
			}
			if KeyOf(float64(7)) != "7" || KeyOf("7") != "7" || KeyOf(nil) != "" {
				t.Errorf("KeyOf: %q %q %q", KeyOf(float64(7)), KeyOf("7"), KeyOf(nil))
			}
		})
	}
}
