// Package seeders holds starting or sample data. `tylix db:seed` runs the
// seeders in order; `tylix db:seed --class DatabaseSeeder` runs one.
package seeders

import "github.com/tylixjs/tylix/go/tylix"

// All registers every seeder.
func All(s *tylix.Seeders) {
	s.Seeder("DatabaseSeeder", databaseSeeder)
}

func databaseSeeder(c *tylix.Ctx) error {
	// e.g.:
	// _, err := c.DB().Table("posts").Create(c.Context(), ordered.New("title", "First post", "body", "..."))
	// return err
	_ = c
	return nil
}
