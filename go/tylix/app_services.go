package tylix

import (
	"errors"
	"time"

	"github.com/tylixjs/tylix/go/auth"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/mail"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/store"
)

// The app's services outside a request, for tests (tylixtest) and tools.
// Each opens them as the server does, once.

func (a *App) openServices() (*services, error) {
	if len(a.errs) > 0 {
		return nil, errors.New(a.errs[0])
	}
	logger := a.logger
	if logger == nil {
		logger = Logging(a.env, a.config.Production)
	}
	if err := a.buildServices(logger); err != nil {
		return nil, err
	}
	return a.services, nil
}

// DB is the app's database.
func (a *App) DB() (*db.DB, error) {
	s, err := a.openServices()
	if err != nil {
		return nil, err
	}
	return s.db, nil
}

// Mailer is the app's mailer (mail_logs included).
func (a *App) Mailer() (*mail.Mailer, error) {
	s, err := a.openServices()
	if err != nil {
		return nil, err
	}
	return s.mailer, nil
}

// Store is the app's store.
func (a *App) Store() (*store.Store, error) {
	s, err := a.openServices()
	if err != nil {
		return nil, err
	}
	return s.store, nil
}

// AccessToken signs an access token for userID with the app's keys, as
// signing in does but without a session (Node's test client signs the
// same): requests carrying it as "Authorization: Bearer <token>" are that
// user's until it expires. Needs App.Auth().
func (a *App) AccessToken(userID any, ttl time.Duration) (string, error) {
	s, err := a.openServices()
	if err != nil {
		return "", err
	}
	if s.auth == nil {
		return "", errors.New("tylix: AccessToken needs App.Auth()")
	}
	return s.auth.sessions.signer.Sign(ordered.New("userId", userID), auth.SignOptions{Type: "access", ExpiresIn: ttl, Subject: jsString(userID)})
}
