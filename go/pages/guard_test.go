package pages

import (
	"testing"

	"go.tylix.dev/ordered"
)

func TestGuardCheck(t *testing.T) {
	if _, _, ok := GuardCheck(SessionSignedOut, nil, nil, "/a"); !ok {
		t.Fatal("no permissions: the page goes out")
	}
	status, body, ok := GuardCheck(SessionSignedOut, nil, []string{"posts.edit"}, "/admin?tab=2")
	redirect, _ := body.String("redirect")
	if ok || status != 401 || redirect != "/login?next=%2Fadmin%3Ftab%3D2" {
		t.Fatalf("signed out: %d %v", status, body)
	}
	if status, _, _ := GuardCheck(SessionUnknown, nil, []string{"a"}, "/"); status != 500 {
		t.Fatalf("unknown: %d", status)
	}
	ann, _ := ordered.DecodeObject([]byte(`{"id":1,"access":{"permissions":["posts.*"],"denied":["posts.delete"]}}`))
	if _, _, ok := GuardCheck(SessionUser, ann, []string{"posts.create"}, "/"); !ok {
		t.Fatal("posts.* allows posts.create")
	}
	status, body, ok = GuardCheck(SessionUser, ann, []string{"posts.create", "posts.delete"}, "/")
	data, _ := ordered.Marshal(body)
	if ok || status != 403 || string(data) != `{"error":"You don't have access to this page.","guard":"forbidden","required":["posts.create","posts.delete"]}` {
		t.Fatalf("denied: %d %s", status, data)
	}
	admin, _ := ordered.DecodeObject([]byte(`{"id":2,"access":{"superAdmin":true}}`))
	if _, _, ok := GuardCheck(SessionUser, admin, []string{"anything"}, "/"); !ok {
		t.Fatal("a super admin passes")
	}
	bare, _ := ordered.DecodeObject([]byte(`{"id":3}`))
	if status, _, _ := GuardCheck(SessionUser, bare, []string{"posts.create"}, "/"); status != 403 {
		t.Fatal("no access snapshot: forbidden")
	}
}
