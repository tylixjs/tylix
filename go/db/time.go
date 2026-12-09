package db

import (
	"strconv"
	"strings"
	"time"
)

// MsFromISO reads a time the ORM stored, in milliseconds since the epoch:
// 2026-12-02T09:30:00.123Z, without the fraction or the Z, or with a
// space for the T (MySQL's DATETIME text). Times without a zone are read
// as UTC, as the Node backend writes them. ok is false for anything else.
func MsFromISO(text string) (int64, bool) {
	text = strings.TrimSuffix(strings.TrimSpace(text), "Z")
	date, clock, hasClock := strings.Cut(text, "T")
	if !hasClock {
		date, clock, hasClock = strings.Cut(text, " ")
	}
	parts := strings.SplitN(date, "-", 3)
	if len(parts) != 3 {
		return 0, false
	}
	year, err1 := strconv.ParseInt(parts[0], 10, 64)
	month, err2 := strconv.Atoi(parts[1])
	day, err3 := strconv.Atoi(parts[2])
	if err1 != nil || err2 != nil || err3 != nil || month < 1 || month > 12 || day < 1 || day > 31 {
		return 0, false
	}
	ms := time.Date(int(year), time.Month(month), day, 0, 0, 0, 0, time.UTC).UnixMilli()
	if !hasClock {
		return ms, true
	}
	hms, fraction, hasFraction := strings.Cut(clock, ".")
	f := strings.Split(hms, ":")
	if len(f) < 2 || len(f) > 3 {
		return 0, false
	}
	var units [3]int64
	for i, s := range f {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return 0, false
		}
		units[i] = n
	}
	if units[0] > 23 || units[1] > 59 || units[2] > 60 {
		return 0, false
	}
	ms += units[0]*3_600_000 + units[1]*60_000 + units[2]*1000
	if hasFraction {
		// The first three digits count; what follows them is ignored.
		digits := []rune(fraction)
		if len(digits) > 3 {
			digits = digits[:3]
		}
		if len(digits) == 0 {
			return 0, false
		}
		n := int64(0)
		for i := range 3 {
			n *= 10
			if i < len(digits) {
				if digits[i] < '0' || digits[i] > '9' {
					return 0, false
				}
				n += int64(digits[i] - '0')
			}
		}
		ms += n
	}
	return ms, true
}

// ISOFromMs is new Date(ms).toISOString().
func ISOFromMs(ms int64) string { return ISO(time.UnixMilli(ms)) }
