// Package porttest is the contract every ports.Store must keep (spec 011 FR-011, spec 012 FR-017, FR-022): the
// working fake and every real adapter run the same suite, so a difference between them is a finding, not a
// special case. open returns a fresh, empty store for one test; the suite never reaches outside the port.
package porttest

import (
	"context"
	"errors"
	"math/rand"
	"reflect"
	"strings"
	"testing"
	"testing/quick"
	"time"

	"example.com/bfftemplate/bff/ports"
)

// Run exercises one store implementation against the contract, one subtest per clause.
func Run(t *testing.T, open func(t *testing.T) ports.Store) {
	t.Helper()
	t.Run("a note reads back for its owner", func(t *testing.T) { readsBack(t, open) })
	runNotFoundLookups(t, open)
	for _, clause := range []struct {
		name string
		run  func(t *testing.T, open func(t *testing.T) ports.Store)
	}{
		{"the same id for two owners holds two notes", sameIDTwoOwners},
		{"a put with the same owner and id replaces the note", putReplaces},
		{"put_if_absent inserts new note and rejects duplicates", putIfAbsentBehavior},
		{"an ended context stops Put", endedContextStopsPut},
		{"an ended context stops PutIfAbsent", endedContextStopsPutIfAbsent},
		{"an ended context stops Get", endedContextStopsGet},
		{"a canceled Put stores no note", canceledPutStoresNoNote},
		{"owners and ids that look like paths stay separate", pathLikeNames},
		{"put accepts admissible notes property", putAcceptsAdmissibleNoteProperty},
		{"put/get round-trip preserves notes property", putGetRoundTripPreservesNoteProperty},
	} {
		t.Run(clause.name, func(t *testing.T) { clause.run(t, open) })
	}
}

// RunDurable verifies that a note written to one store instance survives reopening a new instance
// backed by the same storage, and remains isolated from other owners. newStorage must return an opener
// bound to one fresh backing store whose repeated calls reopen that same store.
func RunDurable(t *testing.T, newStorage func(t *testing.T) func() ports.Store) {
	t.Helper()
	seed := func(t *testing.T) (ports.Store, ports.Note) {
		t.Helper()
		open := newStorage(t)
		note := ports.Note{
			Owner:      "ana",
			ID:         "n1",
			Title:      "kept",
			Body:       "across a restart",
			CreateTime: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC),
		}
		if err := open().Put(context.Background(), note); err != nil {
			t.Fatal(err)
		}
		return open(), note
	}

	t.Run("owner lookup succeeds", func(t *testing.T) {
		// Arrange
		reopened, _ := seed(t)

		// Act
		_, err := reopened.Get(context.Background(), "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("after restart lookup error: got %v; want nil", err)
		}
	})

	t.Run("owner reads stored note", func(t *testing.T) {
		// Arrange
		reopened, want := seed(t)

		// Act
		got, err := reopened.Get(context.Background(), "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("after restart lookup error: got %v; want nil", err)
		}
		if got != want {
			t.Fatalf("after restart note: got %+v; want %+v", got, want)
		}
	})

	t.Run("another owner gets not found", func(t *testing.T) {
		// Arrange
		reopened, _ := seed(t)

		// Act
		_, err := reopened.Get(context.Background(), "bob", "n1")

		// Assert
		if !errors.Is(err, ports.ErrNotFound) {
			t.Fatalf("another owner after restart: got %v; want %v", err, ports.ErrNotFound)
		}
	})

	t.Run("put_if_absent returns already exists after restart and keeps original", func(t *testing.T) {
		// Arrange
		reopened, want := seed(t)

		// Act
		err := reopened.PutIfAbsent(context.Background(), ports.Note{
			Owner: "ana",
			ID:    "n1",
			Title: "mutated",
			Body:  "should not replace",
		})
		got, getErr := reopened.Get(context.Background(), "ana", "n1")

		// Assert
		if !errors.Is(err, ports.ErrAlreadyExists) {
			t.Fatalf("put_if_absent after restart: got %v; want %v", err, ports.ErrAlreadyExists)
		}
		if getErr != nil || got != want {
			t.Fatalf("original note changed after rejected PutIfAbsent: got %+v, %v; want %+v, nil", got, getErr, want)
		}
	})
}

func readsBack(t *testing.T, open func(t *testing.T) ports.Store) {
	note := ports.Note{Owner: "ana", ID: "n1", Title: "Shopping", Body: "milk", CreateTime: time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)}

	t.Run("succeeds", func(t *testing.T) {
		// Arrange
		store := open(t)
		ctx := context.Background()
		if err := store.Put(ctx, note); err != nil {
			t.Fatal(err)
		}

		// Act
		_, err := store.Get(ctx, "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("read back error: got %v; want nil", err)
		}
	})

	t.Run("returns stored note", func(t *testing.T) {
		// Arrange
		store := open(t)
		ctx := context.Background()
		if err := store.Put(ctx, note); err != nil {
			t.Fatal(err)
		}

		// Act
		got, err := store.Get(ctx, "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("read back error: got %v; want nil", err)
		}
		if got != note {
			t.Fatalf("read back note: got %+v; want %+v", got, note)
		}
	})
}

func runNotFoundLookups(t *testing.T, open func(t *testing.T) ports.Store) {
	t.Helper()
	cases := []struct {
		name  string
		owner string
		id    string
	}{
		{"another owner does not see a stored note", "bob", "n1"},
		{"an absent id is not found", "ana", "n2"},
		{"an empty owner does not see a stored note", "", "n1"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Arrange
			store := open(t)
			ctx := context.Background()
			if err := store.Put(ctx, ports.Note{Owner: "ana", ID: "n1", Title: "t"}); err != nil {
				t.Fatal(err)
			}

			// Act
			_, err := store.Get(ctx, tc.owner, tc.id)

			// Assert
			if !errors.Is(err, ports.ErrNotFound) {
				t.Fatalf("%s: got %v; want %v", tc.name, err, ports.ErrNotFound)
			}
		})
	}
}

func sameIDTwoOwners(t *testing.T, open func(t *testing.T) ports.Store) {
	owners := []string{"ana", "bob"}
	seedBoth := func(t *testing.T) ports.Store {
		t.Helper()
		store := open(t)
		ctx := context.Background()
		for _, owner := range owners {
			if err := store.Put(ctx, ports.Note{Owner: owner, ID: "shared", Title: owner}); err != nil {
				t.Fatal(err)
			}
		}
		return store
	}

	for _, targetOwner := range owners {
		t.Run(targetOwner+"/succeeds", func(t *testing.T) {
			// Arrange
			store := seedBoth(t)

			// Act
			_, err := store.Get(context.Background(), targetOwner, "shared")

			// Assert
			if err != nil {
				t.Fatalf("%s lookup error: got %v; want nil", targetOwner, err)
			}
		})

		t.Run(targetOwner+"/returns owner title", func(t *testing.T) {
			// Arrange
			store := seedBoth(t)

			// Act
			got, err := store.Get(context.Background(), targetOwner, "shared")

			// Assert
			if err != nil {
				t.Fatalf("%s lookup error: got %v; want nil", targetOwner, err)
			}
			if got.Title != targetOwner {
				t.Fatalf("%s title: got %q; want %q", targetOwner, got.Title, targetOwner)
			}
		})
	}
}

func putReplaces(t *testing.T, open func(t *testing.T) ports.Store) {
	seedOverwrite := func(t *testing.T) ports.Store {
		t.Helper()
		store := open(t)
		ctx := context.Background()
		if err := store.Put(ctx, ports.Note{Owner: "ana", ID: "n1", Title: "first"}); err != nil {
			t.Fatal(err)
		}
		if err := store.Put(ctx, ports.Note{Owner: "ana", ID: "n1", Title: "second"}); err != nil {
			t.Fatal(err)
		}
		return store
	}

	t.Run("succeeds", func(t *testing.T) {
		// Arrange
		store := seedOverwrite(t)

		// Act
		_, err := store.Get(context.Background(), "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("after overwrite lookup error: got %v; want nil", err)
		}
	})

	t.Run("returns replacement title", func(t *testing.T) {
		// Arrange
		store := seedOverwrite(t)

		// Act
		got, err := store.Get(context.Background(), "ana", "n1")

		// Assert
		if err != nil {
			t.Fatalf("after overwrite lookup error: got %v; want nil", err)
		}
		if got.Title != "second" {
			t.Fatalf("after overwrite title: got %q; want %q", got.Title, "second")
		}
	})
}

func putIfAbsentBehavior(t *testing.T, open func(t *testing.T) ports.Store) {
	store := open(t)
	ctx := context.Background()
	first := ports.Note{
		Owner:      "ana",
		ID:         "n1",
		Title:      "first",
		Body:       "original",
		CreateTime: time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC),
	}
	if err := store.PutIfAbsent(ctx, first); err != nil {
		t.Fatalf("initial PutIfAbsent: %v", err)
	}
	got, err := store.Get(ctx, "ana", "n1")
	if err != nil || got != first {
		t.Fatalf("read back after PutIfAbsent: got %+v, %v; want %+v", got, err, first)
	}
	duplicate := ports.Note{
		Owner:      "ana",
		ID:         "n1",
		Title:      "second",
		Body:       "overwrite",
		CreateTime: first.CreateTime.Add(time.Minute),
	}
	if err := store.PutIfAbsent(ctx, duplicate); !errors.Is(err, ports.ErrAlreadyExists) {
		t.Fatalf("duplicate PutIfAbsent: got %v, want %v", err, ports.ErrAlreadyExists)
	}
	afterDup, err := store.Get(ctx, "ana", "n1")
	if err != nil || afterDup != first {
		t.Fatalf("original note altered after duplicate PutIfAbsent: got %+v, %v; want %+v", afterDup, err, first)
	}
	otherOwner := ports.Note{
		Owner:      "bob",
		ID:         "n1",
		Title:      "bob note",
		Body:       "separate owner",
		CreateTime: first.CreateTime.Add(2 * time.Minute),
	}
	if err := store.PutIfAbsent(ctx, otherOwner); err != nil {
		t.Fatalf("other owner PutIfAbsent: %v", err)
	}
	gotBob, err := store.Get(ctx, "bob", "n1")
	if err != nil || gotBob != otherOwner {
		t.Fatalf("bob note: got %+v, %v; want %+v", gotBob, err, otherOwner)
	}
}

func endedContextStopsPutIfAbsent(t *testing.T, open func(t *testing.T) ports.Store) {
	store := open(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := store.PutIfAbsent(ctx, ports.Note{Owner: "ana", ID: "n-canceled"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("put_if_absent with canceled context: got %v, want %v", err, context.Canceled)
	}
	_, getErr := store.Get(context.Background(), "ana", "n-canceled")
	if !errors.Is(getErr, ports.ErrNotFound) {
		t.Fatalf("canceled PutIfAbsent stored note: got %v, want %v", getErr, ports.ErrNotFound)
	}
}

func endedContextStopsPut(t *testing.T, open func(t *testing.T) ports.Store) {
	// Arrange
	store := open(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	// Act
	err := store.Put(ctx, ports.Note{Owner: "ana", ID: "n1"})

	// Assert
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("put with canceled context: got %v, want %v", err, context.Canceled)
	}
}

func endedContextStopsGet(t *testing.T, open func(t *testing.T) ports.Store) {
	// Arrange
	store := open(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	// Act
	_, err := store.Get(ctx, "ana", "n1")

	// Assert
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("get with canceled context: got %v, want %v", err, context.Canceled)
	}
}

func canceledPutStoresNoNote(t *testing.T, open func(t *testing.T) ports.Store) {
	// Arrange
	store := open(t)
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if putErr := store.Put(canceledCtx, ports.Note{Owner: "ana", ID: "n1"}); !errors.Is(putErr, context.Canceled) {
		t.Fatalf("canceled put error: got %v; want %v", putErr, context.Canceled)
	}

	// Act
	_, err := store.Get(context.Background(), "ana", "n1")

	// Assert
	if !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("after canceled put: got %v, want %v", err, ports.ErrNotFound)
	}
}

func pathLikeNames(t *testing.T, open func(t *testing.T) ports.Store) {
	cases := []struct {
		name  string
		owner string
		id    string
		title string
	}{
		{"slash in owner", "a/b", "c", "a"},
		{"slash in id", "a", "b/c", "b"},
		{"dotdot owner", "..", "x", "c"},
		{"dotdot id", "a", "..", "d"},
		{"nul byte in owner", "a\x00b", "c", "e"},
	}

	seedAll := func(t *testing.T) ports.Store {
		t.Helper()
		store := open(t)
		ctx := context.Background()
		for _, seed := range cases {
			if err := store.Put(ctx, ports.Note{Owner: seed.owner, ID: seed.id, Title: seed.title}); err != nil {
				t.Fatalf("seed %s: %v", seed.name, err)
			}
		}
		return store
	}

	for _, tc := range cases {
		t.Run(tc.name+"/succeeds", func(t *testing.T) {
			// Arrange
			store := seedAll(t)

			// Act
			_, err := store.Get(context.Background(), tc.owner, tc.id)

			// Assert
			if err != nil {
				t.Fatalf("%s lookup error: got %v; want nil", tc.name, err)
			}
		})

		t.Run(tc.name+"/returns stored title", func(t *testing.T) {
			// Arrange
			store := seedAll(t)

			// Act
			got, err := store.Get(context.Background(), tc.owner, tc.id)

			// Assert
			if err != nil {
				t.Fatalf("%s lookup error: got %v; want nil", tc.name, err)
			}
			if got.Title != tc.title {
				t.Fatalf("%s title: got %q; want %q", tc.name, got.Title, tc.title)
			}
		})
	}
}

var noteAlphabet = []rune("abcABC012/\\..%~ \t\n\x00é中")

func randomNoteString(r *rand.Rand, maxLen int) string {
	n := r.Intn(maxLen + 1)
	var b strings.Builder
	for range n {
		b.WriteRune(noteAlphabet[r.Intn(len(noteAlphabet))])
	}
	return b.String()
}

type admissibleNote struct {
	note ports.Note
}

func (admissibleNote) Generate(r *rand.Rand, _ int) reflect.Value {
	return reflect.ValueOf(admissibleNote{
		note: ports.Note{
			Owner:      randomNoteString(r, 16),
			ID:         randomNoteString(r, 16),
			Title:      "t" + randomNoteString(r, 24),
			Body:       randomNoteString(r, 32),
			CreateTime: time.Unix(r.Int63n(2_000_000_000), 0).UTC(),
		},
	})
}

func checkAdmissibleNoteProperty(t *testing.T, open func(t *testing.T) ports.Store, name string, prop func(context.Context, ports.Store, admissibleNote) bool) {
	t.Helper()
	// Arrange
	store := open(t)
	ctx := context.Background()
	cfg := &quick.Config{Rand: rand.New(rand.NewSource(1))}

	// Act
	err := quick.Check(func(sample admissibleNote) bool { return prop(ctx, store, sample) }, cfg)

	// Assert
	if err != nil {
		t.Fatalf("%s property failed: %v", name, err)
	}
}

func putAcceptsAdmissibleNoteProperty(t *testing.T, open func(t *testing.T) ports.Store) {
	checkAdmissibleNoteProperty(t, open, "put admissible note", func(ctx context.Context, store ports.Store, sample admissibleNote) bool {
		return store.Put(ctx, sample.note) == nil
	})
}

func putGetRoundTripPreservesNoteProperty(t *testing.T, open func(t *testing.T) ports.Store) {
	checkAdmissibleNoteProperty(t, open, "put/get round-trip", func(ctx context.Context, store ports.Store, sample admissibleNote) bool {
		if err := store.Put(ctx, sample.note); err != nil {
			return false
		}
		got, err := store.Get(ctx, sample.note.Owner, sample.note.ID)
		return err == nil && got == sample.note
	})
}
