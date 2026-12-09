// Package routes holds the app's routes. Each handler's return type (and
// the body type of PostJSON, PutJSON, PatchJSON) becomes its type in the
// typed client (app/types/api.d.ts), so a page calling useApi("/api/hello")
// knows what comes back.
package routes

import "github.com/tylixjs/tylix/go/tylix"

// All registers every route.
func All(r *tylix.Router) {
	tylix.Get(r, "/api/hello", hello)
	postRoutes(r)
	uploadRoutes(r)
}

// Hello is what /api/hello answers.
type Hello struct {
	Message string `json:"message"`
	Backend string `json:"backend"`
}

func hello(*tylix.Ctx) (Hello, error) {
	return Hello{Message: "Hello from Go", Backend: "go"}, nil
}
