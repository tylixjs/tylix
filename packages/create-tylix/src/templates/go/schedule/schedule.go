// Package schedule holds the scheduled tasks: `tylix schedule:work` runs
// them, in the server's local time. A failing task is logged and the
// others keep running.
package schedule

import "go.tylix.dev/tylix"

// All registers every task.
func All(s *tylix.Schedule) {
	// e.g.:
	// s.Daily("03:00", "cleanup", cleanup)
	// s.Every("5m", "sync", sync)
	_ = s
}

// func cleanup(c *tylix.Ctx) error {
// 	_, err := c.DB().Table("posts").Where("status", "draft").Delete(c.Context())
// 	return err
// }
