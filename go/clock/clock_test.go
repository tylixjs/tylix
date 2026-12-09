package clock

import (
	"testing"
	"time"
)

func TestSetAndRestore(t *testing.T) {
	at := time.Date(2030, 1, 2, 3, 4, 5, 0, time.UTC)
	restore := Set(func() time.Time { return at })
	if !Now().Equal(at) {
		t.Fatalf("Now = %v", Now())
	}
	inner := Set(func() time.Time { return at.Add(time.Hour) })
	if !Now().Equal(at.Add(time.Hour)) {
		t.Fatalf("nested Now = %v", Now())
	}
	inner()
	if !Now().Equal(at) {
		t.Fatalf("after inner restore Now = %v", Now())
	}
	restore()
	if time.Since(Now()) > time.Minute {
		t.Fatalf("not restored: %v", Now())
	}
}
