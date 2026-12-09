package tylix

import (
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/tylixjs/tylix/go/internal/jsstr"
	"github.com/tylixjs/tylix/go/ordered"
)

// The auth forms' rules (the generated app/validators/AuthValidator) and
// the password policy (checkPasswordStrength in @tylix/auth), with the
// same messages, so a form shows the same errors whichever backend
// answers.

const (
	minPasswordLength = 8
	maxPasswordLength = 128
)

var (
	jsLen   = jsstr.Len
	jsSpace = jsstr.IsSpace
)

// isEmail is /^[^\s@]+@[^\s@]+\.[^\s@]+$/.
func isEmail(s string) bool {
	local, domain, ok := strings.Cut(s, "@")
	plain := func(part string) bool {
		return part != "" && !strings.ContainsFunc(part, func(c rune) bool { return jsSpace(c) || c == '@' })
	}
	if !ok || !plain(local) || !plain(domain) {
		return false
	}
	chars := []rune(domain)
	for i, c := range chars {
		if c == '.' && i > 0 && i+1 < len(chars) {
			return true
		}
	}
	return false
}

type ruleKind int

const (
	ruleRequired ruleKind = iota
	ruleString
	ruleEmail
	ruleMinLength
	ruleMaxLength
)

type rule struct {
	kind    ruleKind
	n       int
	message string
}

func blank(v any, ok bool) bool { return !ok || v == nil || v == "" }

func (r rule) check(v any, ok bool) (string, bool) {
	missing := !ok || v == nil
	s, isString := v.(string)
	switch r.kind {
	case ruleRequired:
		list, isList := v.([]any)
		if blank(v, ok) || isList && len(list) == 0 {
			return r.message, true
		}
	case ruleString:
		if !missing && !isString {
			return "This field must be a string.", true
		}
	case ruleEmail:
		if !missing && !(isString && isEmail(s)) {
			return r.message, true
		}
	case ruleMinLength:
		if isString && jsLen(s) < r.n {
			return r.message, true
		}
	case ruleMaxLength:
		if isString && jsLen(s) > r.n {
			return r.message, true
		}
	}
	return "", false
}

type field struct {
	name  string
	rules []rule
}

// validateFields is validate() from @tylix/shared/validation: the first
// failing rule of each field, keyed by field, in schema order. nil when
// the data passes.
func validateFields(data any, schema []field) *ordered.Object {
	obj, _ := data.(*ordered.Object)
	errors := &ordered.Object{}
	for _, f := range schema {
		var v any
		var ok bool
		if obj != nil {
			v, ok = obj.Get(f.name)
		}
		required := slices.ContainsFunc(f.rules, func(r rule) bool { return r.kind == ruleRequired })
		if !required && blank(v, ok) {
			continue
		}
		for _, r := range f.rules {
			if message, failed := r.check(v, ok); failed {
				errors.Set(f.name, []any{message})
				break
			}
		}
	}
	if errors.Len() == 0 {
		return nil
	}
	return errors
}

func emailRules() []rule {
	return []rule{{kind: ruleRequired, message: "Enter your email address."}, {kind: ruleString}, {kind: ruleEmail, message: "Enter a valid email address."}}
}

func newPasswordRules() []rule {
	return []rule{
		{kind: ruleRequired, message: "Choose a password."},
		{kind: ruleString},
		{kind: ruleMinLength, n: minPasswordLength, message: "Password must be at least " + strconv.Itoa(minPasswordLength) + " characters."},
		{kind: ruleMaxLength, n: maxPasswordLength, message: "Password must be at most " + strconv.Itoa(maxPasswordLength) + " characters."},
	}
}

func validateRegister(data any) *ordered.Object {
	return validateFields(data, []field{
		{"name", []rule{{kind: ruleRequired, message: "Enter your name."}, {kind: ruleString}, {kind: ruleMaxLength, n: 100, message: "This field must be at most 100 characters."}}},
		{"email", emailRules()},
		{"password", newPasswordRules()},
	})
}

func validateLogin(data any) *ordered.Object {
	return validateFields(data, []field{
		{"email", emailRules()},
		{"password", []rule{{kind: ruleRequired, message: "Enter your password."}, {kind: ruleString}}},
	})
}

// validateEmailOnly is forgotPasswordSchema and resendVerificationSchema.
func validateEmailOnly(data any) *ordered.Object {
	return validateFields(data, []field{{"email", emailRules()}})
}

func validateResetPassword(data any) *ordered.Object {
	return validateFields(data, []field{
		{"email", emailRules()},
		{"token", []rule{{kind: ruleRequired, message: "This reset link is incomplete."}, {kind: ruleString}}},
		{"password", newPasswordRules()},
	})
}

func validateChangePassword(data any) *ordered.Object {
	return validateFields(data, []field{
		{"currentPassword", []rule{{kind: ruleRequired, message: "Enter your current password."}, {kind: ruleString}}},
		{"password", newPasswordRules()},
	})
}

// ---- Password policy ----

var commonPasswords = strings.Fields(`
123456 123456789 12345678 password qwerty123 qwerty 12345 1234567 111111 123123 abc123 password1 1234567890
000000 iloveyou 1q2w3e4r 1qaz2wsx qwertyuiop 654321 666666 987654321 121212 123321 7777777 112233
dragon monkey letmein football baseball welcome admin login master hello freedom whatever shadow
sunshine princess trustno1 starwars passw0rd password123 superman batman michael jennifer charlie
donald zaq12wsx asdfghjkl asdfgh qazwsx 1q2w3e 1q2w3e4r5t q1w2e3r4 aa123456 qwer1234 abcd1234 a123456
123qwe 123abc admin123 root toor changeme default secret letmein1 welcome1 welcome123 password! p@ssw0rd
p@ssword pa$$word passwort motdepasse contraseña senha 11111111 00000000 88888888 12341234 123654
1111111111 zxcvbnm zxcvbnm123 asdf1234 qwerty1 iloveyou1 princess1 football1 monkey123 dragon123
mustang access hunter2 ninja azerty solo loveme flower hottie lovely 696969 baseball1 jordan23
computer internet samsung google apple1 tylix tylix123 testtest test1234 test123 guest guest123
summer2024 winter2024 spring2024 autumn2024 summer2025 winter2025 summer2026 winter2026 spring2026
`)

func isCommon(lower string) bool {
	stripped := strings.TrimRight(lower, "!@#$.")
	return slices.ContainsFunc(commonPasswords, func(w string) bool { return w == lower || w == stripped })
}

// isSequential: every UTF-16 unit one more (or one less) than the one
// before.
func isSequential(s string) bool {
	u := utf16.Encode([]rune(s))
	if len(u) < 4 {
		return false
	}
	up, down := true, true
	for i := 1; i < len(u); i++ {
		d := int(u[i]) - int(u[i-1])
		up = up && d == 1
		down = down && d == -1
	}
	return up || down
}

// isRepeated is /^(.)\1+$/: one character, repeated.
func isRepeated(s string) bool {
	u := utf16.Encode([]rune(s))
	if len(u) < 2 || u[0] == '\n' {
		return false
	}
	for _, c := range u {
		if c != u[0] {
			return false
		}
	}
	return true
}

func isASCIIAlnum(c rune) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
}

func contextualParts(inputs []string) []string {
	var parts []string
	for _, input := range inputs {
		lower := jsstr.Lower(input)
		local, _, _ := strings.Cut(lower, "@")
		pieces := append([]string{local}, strings.FieldsFunc(lower, func(c rune) bool { return !isASCIIAlnum(c) })...)
		for _, p := range pieces {
			if jsLen(p) >= 4 && !slices.Contains(parts, p) {
				parts = append(parts, p)
			}
		}
	}
	return parts
}

// passwordRules is checkPasswordStrength(password, { userInputs }): the
// problems with a new password, none when it is fine.
func passwordRules(password string, userInputs []string) []string {
	var problems []string
	length := len([]rune(password))
	if length < minPasswordLength {
		problems = append(problems, "Password must be at least "+strconv.Itoa(minPasswordLength)+" characters.")
	}
	if length > maxPasswordLength {
		problems = append(problems, "Password must be at most "+strconv.Itoa(maxPasswordLength)+" characters.")
	}
	lower := jsstr.Lower(password)
	if isCommon(lower) {
		problems = append(problems, "This password is too common. Choose something less predictable.")
	} else if isRepeated(password) || isSequential(lower) {
		problems = append(problems, "Avoid repeated or sequential characters.")
	}
	for _, p := range contextualParts(userInputs) {
		if strings.Contains(lower, p) {
			problems = append(problems, "Don't use your name or email address in your password.")
			break
		}
	}
	return problems
}
