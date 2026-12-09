// Package jobs holds the app's background jobs: work that shouldn't make a
// request wait (emails, exports, webhooks). `tylix queue:work` runs them.
// Queue one from a route:
//
//	c.Dispatch("SendInvoice", map[string]any{"invoiceId": 7})
//
// `tylix make:job SendInvoice` adds one here.
package jobs

import "github.com/tylixjs/tylix/go/tylix"

// All registers every job.
func All(q *tylix.Jobs) {
	q.Job("SendWelcomeEmail", SendWelcomeEmail)
}
