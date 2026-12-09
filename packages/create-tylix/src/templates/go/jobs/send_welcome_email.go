package jobs

import (
	"fmt"

	"github.com/tylixjs/tylix/go/tylix"
)

// SendWelcomeEmail is queued with {"userId": ...} when someone signs up
// (POST /api/register). An error retries the job, then marks it failed
// with the error on its row in the jobs table.
func SendWelcomeEmail(job *tylix.Job) error {
	var payload struct {
		UserID any `json:"userId"`
	}
	if err := job.Bind(&payload); err != nil {
		return err
	}
	user, err := job.DB().Table("users").Where("id", payload.UserID).First(job.Context())
	if err != nil {
		return err
	}
	if user == nil {
		return nil // deleted since sign-up: nothing to send
	}
	// Send a real email with job.Mail() (views in resources/mail). Logged
	// here so the job is visible in the worker.
	email, _ := user.String("email")
	id, _ := user.Get("id")
	fmt.Printf("Welcome email for %s (user %v)\n", email, id)
	return nil
}
