package tylix

import (
	"encoding/json"
	"net/url"
	"strings"
	"time"
	"unicode/utf16"

	"go.tylix.dev/auth"
	"go.tylix.dev/db"
	"go.tylix.dev/internal/jsstr"
	"go.tylix.dev/ordered"
)

// Passkeys: createPasskeys in @tylix/auth and the AuthController's
// endpoints, on the same passkeys table and cookie. A passkey belongs to
// the site's host name: APP_URL's, or PASSKEY_RP_ID to share it between
// subdomains.

const (
	passkeyCookie = "auth.passkey"
	passkeyTTL    = 5 * time.Minute
)

// passkeySite is the host name passkeys are for, and the origins their
// answers may come from.
func (st *authState) passkeySite(c *Ctx) (string, []string) {
	host := cmpOr(c.Request.Host, "localhost:3000")
	base := "http://" + host
	if st.appURLSet {
		base = st.appURL
	}
	rpID, origin := "", base
	if u, err := url.Parse(base); err == nil {
		rpID, origin = u.Hostname(), u.Scheme+"://"+u.Host
	}
	origins := []string{origin}
	if !st.production {
		// The dev server may run on another port than APP_URL says.
		origins = append(origins, "http://"+host)
	}
	return cmpOr(st.env.Get("PASSKEY_RP_ID"), rpID), origins
}

// rememberChallenge is a new challenge, and the sealed cookie that brings
// it back.
func (st *authState) rememberChallenge(c *Ctx, kind string, userID any) (string, error) {
	challenge := auth.RandomToken(32)
	secure := st.stateCookieSecure(c)
	sealed, err := st.sealer.Seal(ordered.New("c", challenge, "k", kind, "u", userID), "passkey", passkeyTTL)
	if err != nil {
		return "", err
	}
	setCookies(c, []string{auth.SetCookie(hostCookieName(passkeyCookie, secure), sealed, "/", int64(passkeyTTL/time.Second), secure)})
	return challenge, nil
}

// recallChallenge is the challenge this browser was given, once; "" when
// there is none for this kind and user.
func (st *authState) recallChallenge(c *Ctx, kind string, userID any) (string, error) {
	secure := st.stateCookieSecure(c)
	name := hostCookieName(passkeyCookie, secure)
	setCookies(c, []string{auth.ExpireCookie(name, "/", secure)})
	given := cookieValues(c.Request.Header, name)
	if len(given) == 0 {
		return "", nil
	}
	v, ok := st.sealer.Unseal(given[0], "passkey")
	stored, isObject := v.(*ordered.Object)
	if !ok || !isObject {
		return "", nil
	}
	k, _ := stored.String("k")
	u, _ := stored.Get("u")
	challenge, _ := stored.String("c")
	if k != kind || jsString(u) != jsString(userID) || challenge == "" {
		return "", nil
	}
	uses, err := st.store.Increment(c.Context(), "passkey:"+sha256Hex(challenge), 1, passkeyTTL)
	if err != nil || uses > 1 {
		return "", err
	}
	return challenge, nil
}

func passkeyAnswer(c *Ctx) auth.PasskeyResponse {
	var answer auth.PasskeyResponse
	if raw, err := ordered.Marshal(bodyField(c, "credential")); err == nil {
		// One that doesn't fit stays empty, and is refused as malformed.
		if json.Unmarshal(raw, &answer) != nil {
			return auth.PasskeyResponse{}
		}
	}
	return answer
}

func passkeysOf(c *Ctx, userID any) ([]db.Row, error) {
	return authOf(c).db.Table("passkeys").Where("user_id", userID).OrderBy("id", db.Asc).Get(c.Context())
}

// safePasskey is Passkey.toSafeObject.
func safePasskey(row db.Row) *ordered.Object {
	at := func(key string) any {
		if ms, ok := rowTime(row, key); ok {
			return db.ISOFromMs(ms)
		}
		return nil
	}
	id, _ := row.Get("id")
	name, _ := row.Get("name")
	return ordered.New("id", id, "name", name, "createdAt", at("created_at"), "lastUsedAt", at("last_used_at"))
}

func authPasskeys(c *Ctx) (any, error) {
	rows, err := passkeysOf(c, c.User().UserID)
	if err != nil {
		return nil, err
	}
	list := make([]any, 0, len(rows))
	for _, row := range rows {
		list = append(list, safePasskey(row))
	}
	return ordered.New("passkeys", list), nil
}

func authPasskeyOptions(c *Ctx) (any, error) {
	st := authOf(c)
	user, err := findUser(c.Context(), st.db, c.User().UserID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return replyError(c, 404, "User not found.")
	}
	id := userID(user)
	rows, err := passkeysOf(c, id)
	if err != nil {
		return nil, err
	}
	exclude := make([]any, 0, len(rows))
	for _, row := range rows {
		credential, _ := rowText(row, "credential_id")
		entry := ordered.New("type", "public-key", "id", credential)
		transports := []any{}
		names, _ := rowText(row, "transports")
		for _, t := range strings.Split(names, ",") {
			if t != "" {
				transports = append(transports, t)
			}
		}
		if len(transports) > 0 {
			entry.Set("transports", transports)
		}
		exclude = append(exclude, entry)
	}
	challenge, err := st.rememberChallenge(c, "create", id)
	if err != nil {
		return nil, err
	}
	rpID, _ := st.passkeySite(c)
	email := userText(user, "email")
	return ordered.New("publicKey", ordered.New(
		"rp", ordered.New("id", rpID, "name", cmpOr(st.env.Get("APP_NAME"), rpID)),
		"user", ordered.New("id", auth.Base64URLEncode([]byte(jsString(id))), "name", email, "displayName", cmpOr(userText(user, "name"), email)),
		"challenge", challenge,
		"pubKeyCredParams", []any{ordered.New("type", "public-key", "alg", -7), ordered.New("type", "public-key", "alg", -257)},
		"timeout", passkeyTTL.Milliseconds(),
		"excludeCredentials", exclude,
		"authenticatorSelection", ordered.New("residentKey", "required", "requireResidentKey", true, "userVerification", "required"),
		"attestation", "none")), nil
}

func authAddPasskey(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	user, err := findUser(ctx, st.db, c.User().UserID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return replyError(c, 404, "User not found.")
	}
	id := userID(user)
	challenge, err := st.recallChallenge(c, "create", id)
	if err != nil {
		return nil, err
	}
	refuse := func(reason string) (any, error) {
		st.log.Warn("[auth] A passkey was refused (" + reason + ").")
		return replyError(c, 400, "This passkey couldn't be added. Please try again.")
	}
	if challenge == "" {
		return refuse("expired")
	}
	rpID, origins := st.passkeySite(c)
	made, err := auth.VerifyPasskeyRegistration(passkeyAnswer(c), auth.PasskeyExpected{Challenge: challenge, RPID: rpID, Origins: origins})
	if err != nil {
		return refuse(err.Error())
	}
	table := st.db.Table("passkeys")
	if taken, err := table.Where("credential_id", made.ID).First(ctx); err != nil {
		return nil, err
	} else if taken != nil {
		return replyError(c, 409, "This passkey is already in use.")
	}
	name := jsstr.Trim(bodyText(c, "name"))
	if units := utf16.Encode([]rune(name)); len(units) > 100 {
		name = string(utf16.Decode(units[:100]))
	}
	row, err := st.db.Table("passkeys").Create(ctx, ordered.New("user_id", id, "credential_id", made.ID, "public_key", made.PublicKey,
		"sign_count", made.SignCount, "name", cmpOr(name, "Passkey"), "transports", strings.Join(made.Transports, ",")))
	if err != nil {
		return nil, err
	}
	event := st.record(c, "passkey.added", id, "", "")
	st.notify(user, "A passkey was added to your account", "Your account can now be opened with a new passkey.", event)
	c.Status(201)
	return ordered.New("passkey", safePasskey(row)), nil
}

func authRemovePasskey(c *Ctx) (any, error) {
	st, me := authOf(c), c.User().UserID
	// Only the user's own; someone else's id looks unknown.
	own, err := passkeysOf(c, me)
	if err != nil {
		return nil, err
	}
	for _, row := range own {
		id, _ := row.Get("id")
		if jsString(id) != c.Param("id") {
			continue
		}
		if _, err := st.db.Table("passkeys").Where("id", id).Delete(c.Context()); err != nil {
			return nil, err
		}
		st.record(c, "passkey.removed", me, "", "")
		return NoContent(), nil
	}
	return replyError(c, 404, "Passkey not found.")
}

func authPasskeyLoginOptions(c *Ctx) (any, error) {
	st := authOf(c)
	challenge, err := st.rememberChallenge(c, "get", nil)
	if err != nil {
		return nil, err
	}
	rpID, _ := st.passkeySite(c)
	return ordered.New("publicKey", ordered.New("challenge", challenge, "timeout", passkeyTTL.Milliseconds(),
		"rpId", rpID, "allowCredentials", []any{}, "userVerification", "required")), nil
}

func authPasskeyLogin(c *Ctx) (any, error) {
	st, ctx := authOf(c), c.Context()
	limit, err := st.passkeyLimiter.Hit(ctx, st.store, c.Info.IP)
	if err != nil {
		return nil, err
	}
	if !limit.Allowed {
		return tooMany(c, limit.RetryAfter, "Too many requests.")
	}
	challenge, err := st.recallChallenge(c, "get", nil)
	if err != nil {
		return nil, err
	}
	refuse := func(reason string, userID any) (any, error) {
		st.log.Warn("[auth] A passkey sign-in was refused (" + reason + ").")
		st.record(c, "login.failed", userID, "passkey", "")
		return replyError(c, 401, "This passkey isn't recognised.")
	}
	if challenge == "" {
		return refuse("expired", nil)
	}
	answer := passkeyAnswer(c)
	var stored db.Row
	if answer.ID != "" && len(answer.ID) <= 1400 {
		if stored, err = st.db.Table("passkeys").Where("credential_id", answer.ID).First(ctx); err != nil {
			return nil, err
		}
	}
	if stored == nil {
		return refuse("unknown_credential", nil)
	}
	owner, _ := stored.Get("user_id")
	user, err := findUser(ctx, st.db, owner)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return refuse("no user", nil)
	}
	id := userID(user)
	publicKey, _ := rowText(stored, "public_key")
	n, _ := stored.Get("sign_count")
	signCount, _ := db.Int64(n)
	rpID, origins := st.passkeySite(c)
	signCount, err = auth.VerifyPasskeyLogin(answer, auth.PasskeyExpected{Challenge: challenge, RPID: rpID, Origins: origins}, publicKey, signCount)
	if err != nil {
		return refuse(err.Error(), id)
	}
	passkeyID, _ := stored.Get("id")
	if _, err := st.db.Table("passkeys").Where("id", passkeyID).TouchUpdate(ctx, ordered.New("sign_count", signCount, "last_used_at", db.NowISO())); err != nil {
		return nil, err
	}
	if err := st.runLoginHooks(c, user); err != nil {
		return nil, err
	}
	cookies, err := st.startSession(c, user, "passkey", bodyField(c, "remember") != false)
	if err != nil {
		return nil, err
	}
	setCookies(c, cookies)
	return ordered.New("user", safeUser(user)), nil
}
