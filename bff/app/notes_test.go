package app

import (
	"context"
	"errors"
	"math/rand"
	"reflect"
	"strings"
	"sync"
	"testing"
	"testing/quick"
	"time"

	"example.com/bfftemplate/bff/adapters/memory"
	"example.com/bfftemplate/bff/ports"
)

func fixedNonUTCClock() func() time.Time {
	return func() time.Time { return time.Date(2026, 10, 31, 1, 2, 3, 0, time.FixedZone("x", 3600)) }
}

func TestCreateTrimsTitle(t *testing.T) {
	// Arrange
	notes := New(memory.New(100))
	notes.now = fixedNonUTCClock()

	// Act
	created, err := notes.Create(context.Background(), "a", "  title  ", "body", "")
	if err != nil {
		t.Fatal(err)
	}

	// Assert
	if created.Title != "title" {
		t.Fatalf("title not trimmed: got %q, want %q", created.Title, "title")
	}
}

func TestCreateNormalizesCreateTimeToUTC(t *testing.T) {
	// Arrange
	notes := New(memory.New(100))
	notes.now = fixedNonUTCClock()

	// Act
	created, err := notes.Create(context.Background(), "a", "title", "body", "")
	if err != nil {
		t.Fatal(err)
	}

	// Assert
	if created.CreateTime.Location() != time.UTC {
		t.Fatalf("create time not in UTC: got %v", created.CreateTime)
	}
}

func TestGetReturnsCreatedNoteForOwner(t *testing.T) {
	// Arrange
	notes := New(memory.New(100))
	notes.now = fixedNonUTCClock()
	ctx := context.Background()
	created, err := notes.Create(ctx, "a", "  title  ", "body", "")
	if err != nil {
		t.Fatal(err)
	}

	// Act
	got, err := notes.Get(ctx, "a", Name(created.ID))

	// Assert
	if err != nil || got != created {
		t.Fatalf("got %+v, %v; want %+v, nil", got, err, created)
	}
}

func TestGetRefusesOtherOwner(t *testing.T) {
	// Arrange
	notes := New(memory.New(100))
	notes.now = fixedNonUTCClock()
	ctx := context.Background()
	created, err := notes.Create(ctx, "a", "title", "body", "")
	if err != nil {
		t.Fatal(err)
	}

	// Act
	_, err = notes.Get(ctx, "b", Name(created.ID))

	// Assert
	if !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("other owner: got %v, want %v", err, ports.ErrNotFound)
	}
}

func TestGetNeverPassesAnInvalidNameToStorage(t *testing.T) {
	cases := []struct {
		label string
		name  string
	}{
		{"empty", ""},
		{"missing id", "notes/"},
		{"uppercase id", "notes/A"},
		{"wrong collection", "tasks/a"},
		{"nested path", "notes/a/b"},
		{"trailing newline", "notes/a\n"},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			// Arrange
			notes := New(failingStore{t})

			// Act
			_, err := notes.Get(context.Background(), "a", tc.name)

			// Assert
			if !errors.Is(err, ports.ErrNotFound) {
				t.Fatalf("%q: got %v, want %v", tc.name, err, ports.ErrNotFound)
			}
		})
	}
}

type failingStore struct{ t *testing.T }

func (s failingStore) Put(context.Context, ports.Note) error {
	s.t.Error("Put was called")
	return nil
}

func (s failingStore) PutIfAbsent(context.Context, ports.Note) error {
	s.t.Error("PutIfAbsent was called")
	return nil
}

func (s failingStore) Get(context.Context, string, string) (ports.Note, error) {
	s.t.Error("Get was called")
	return ports.Note{}, nil
}

func TestStoreFailureIsReturned(t *testing.T) {
	// Arrange
	notes := New(unavailableStore{})

	// Act
	_, err := notes.Create(context.Background(), "a", "t", "", "")

	// Assert
	if !errors.Is(err, ports.ErrUnavailable) {
		t.Fatalf("got %v, want %v", err, ports.ErrUnavailable)
	}
}

type unavailableStore struct{}

func (unavailableStore) Put(context.Context, ports.Note) error { return ports.ErrUnavailable }

func (unavailableStore) PutIfAbsent(context.Context, ports.Note) error {
	return ports.ErrUnavailable
}

func (unavailableStore) Get(context.Context, string, string) (ports.Note, error) {
	return ports.Note{}, ports.ErrUnavailable
}

func TestGeneratedIDRoundTripsThroughNameProperty(t *testing.T) {
	// Arrange: every generated ID round-trips through its resource name.
	property := func(uint8) bool {
		id := newID()
		parsed, ok := ParseName(Name(id))
		return ok && parsed == id
	}

	// Act
	err := quick.Check(property, nil)

	// Assert
	if err != nil {
		t.Fatalf("generated ID round-trip property failed: %v", err)
	}
}

const admissibleIDAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789-"

type admissibleName string

func (admissibleName) Generate(r *rand.Rand, _ int) reflect.Value {
	n := 1 + r.Intn(64)
	var b strings.Builder
	b.Grow(len("notes/") + n)
	b.WriteString("notes/")
	for range n {
		b.WriteByte(admissibleIDAlphabet[r.Intn(len(admissibleIDAlphabet))])
	}
	return reflect.ValueOf(admissibleName(b.String()))
}

func TestParsedNameRebuildsCanonicalIDProperty(t *testing.T) {
	// Arrange: every admissible resource name parses to a valid lowercase ID and rebuilds identically.
	cfg := &quick.Config{Rand: rand.New(rand.NewSource(1))}
	property := func(raw admissibleName) bool {
		name := string(raw)
		id, ok := ParseName(name)
		return ok && Name(id) == name && len(id) >= 1 && len(id) <= 64 && id == strings.ToLower(id)
	}

	// Act
	err := quick.Check(property, cfg)

	// Assert
	if err != nil {
		t.Fatalf("parsed name canonical rebuild property failed: %v", err)
	}
}

func TestTitleProperty(t *testing.T) {
	// Arrange: a stored title is always trimmed, whatever whitespace surrounds it.
	notes := New(memory.New(100))
	property := func(prefix, title string) bool {
		created, err := notes.Create(context.Background(), "a", strings.Repeat(" ", len(prefix)%5)+title, "", "")
		return err == nil && created.Title == strings.TrimSpace(created.Title)
	}

	// Act
	err := quick.Check(property, nil)

	// Assert
	if err != nil {
		t.Fatalf("title trimming property failed: %v", err)
	}
}

func TestCreateIdempotencyWithRequestID(t *testing.T) {
	ctx := context.Background()
	store := memory.New(100)
	notes := New(store)
	now := time.Date(2026, 10, 31, 1, 2, 3, 0, time.UTC)
	notes.now = func() time.Time { return now }

	// Empty request_id stays non-idempotent.
	plain1, err := notes.Create(ctx, "ana", "same", "body", "")
	if err != nil {
		t.Fatal(err)
	}
	plain2, err := notes.Create(ctx, "ana", "same", "body", "")
	if err != nil || plain2.ID == plain1.ID {
		t.Fatalf("empty request_id must create distinct notes: id1=%q id2=%q err=%v", plain1.ID, plain2.ID, err)
	}

	// First idempotent create stores note at original timestamp.
	first, err := notes.Create(ctx, "ana", "  Hello ", "world", "req-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := ParseName(Name(first.ID)); !ok {
		t.Fatalf("invalid generated note id %q", first.ID)
	}

	// Retry with advancing clock and equivalent trimmed title returns original note.
	now = now.Add(5 * time.Minute)
	retry, err := notes.Create(ctx, "ana", "Hello", "world", "req-1")
	if err != nil {
		t.Fatalf("exact retry failed: %v", err)
	}
	if retry != first {
		t.Fatalf("retry returned %+v; want %+v", retry, first)
	}

	// Reusing same request_id with changed title or changed body fails with ErrRequestIDConflict.
	for _, mismatch := range []struct {
		name, title, body string
	}{
		{"changed title", "Different", "world"},
		{"changed body", "Hello", "different"},
	} {
		t.Run(mismatch.name, func(t *testing.T) {
			_, err := notes.Create(ctx, "ana", mismatch.title, mismatch.body, "req-1")
			if !errors.Is(err, ErrRequestIDConflict) {
				t.Fatalf("got %v, want %v", err, ErrRequestIDConflict)
			}
			stored, getErr := notes.Get(ctx, "ana", Name(first.ID))
			if getErr != nil || stored != first {
				t.Fatalf("stored note changed after conflict: got %+v, %v; want %+v", stored, getErr, first)
			}
		})
	}

	// Same request_id under another subject stays isolated.
	other, err := notes.Create(ctx, "bob", "Different", "other body", "req-1")
	if err != nil {
		t.Fatalf("other owner same request_id: %v", err)
	}
	if other.ID == first.ID {
		t.Fatalf("expected distinct note IDs across subjects, got %q", other.ID)
	}
}

func TestIdempotentIDSeparatesLengthBoundaries(t *testing.T) {
	if idempotentID("a\x00b", "c") == idempotentID("a", "b\x00c") {
		t.Fatal("idempotentID collided across NUL boundary")
	}
	if idempotentID("a:b", "c") == idempotentID("a", "b:c") {
		t.Fatal("idempotentID collided across colon boundary")
	}
}

type getFailingAfterExistsStore struct{}

func (getFailingAfterExistsStore) Put(context.Context, ports.Note) error { return nil }
func (getFailingAfterExistsStore) PutIfAbsent(context.Context, ports.Note) error {
	return ports.ErrAlreadyExists
}
func (getFailingAfterExistsStore) Get(context.Context, string, string) (ports.Note, error) {
	return ports.Note{}, ports.ErrUnavailable
}

func TestCreateIdempotentPropagatesStoreErrors(t *testing.T) {
	if _, err := New(unavailableStore{}).Create(context.Background(), "ana", "t", "b", "req-1"); !errors.Is(err, ports.ErrUnavailable) {
		t.Fatalf("PutIfAbsent failure: got %v, want %v", err, ports.ErrUnavailable)
	}
	if _, err := New(getFailingAfterExistsStore{}).Create(context.Background(), "ana", "t", "b", "req-1"); !errors.Is(err, ports.ErrUnavailable) {
		t.Fatalf("Get-after-ErrAlreadyExists failure: got %v, want %v", err, ports.ErrUnavailable)
	}
}

func TestCreateIdempotentConcurrentRetriesReturnSameNote(t *testing.T) {
	notes := New(memory.New(100))
	ctx := context.Background()
	const workers = 8
	results := make(chan ports.Note, workers)
	errs := make(chan error, workers)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			<-start
			note, err := notes.Create(ctx, "ana", "Concurrent", "same payload", "req-concurrent")
			results <- note
			errs <- err
		})
	}
	close(start)
	wg.Wait()
	close(results)
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent create failed: %v", err)
		}
	}
	var expected ports.Note
	first := true
	for got := range results {
		if first {
			expected = got
			first = false
			continue
		}
		if got != expected {
			t.Fatalf("concurrent retry mismatch: got %+v, want %+v", got, expected)
		}
	}
}
