package grpcstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/quick"
	"time"

	connect "connectrpc.com/connect/v2"

	"example.com/bfftemplate/bff/ports"
)

func mustStartOwner(t *testing.T, cfg OwnerConfig) *Owner {
	t.Helper()
	owner, err := StartOwner(cfg)
	if err != nil {
		t.Fatalf("start owner: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = owner.Shutdown(ctx)
	})
	return owner
}

func mustOpenStore(t *testing.T, endpoint string) *Store {
	t.Helper()
	store, err := Open(endpoint)
	if err != nil {
		t.Fatalf("open grpc store: %v", err)
	}
	return store
}

func TestConfigAndEndpointValidation(t *testing.T) {
	cases := []struct {
		name string
		fn   func() error
	}{
		{
			name: "open rejects https",
			fn: func() error {
				_, err := Open("https://127.0.0.1:8080")
				return err
			},
		},
		{
			name: "open rejects non-loopback host",
			fn: func() error {
				_, err := Open("http://example.com:8080")
				return err
			},
		},
		{
			name: "open rejects path",
			fn: func() error {
				_, err := Open("http://127.0.0.1:8080/extra")
				return err
			},
		},
		{
			name: "owner rejects non-loopback listen addr",
			fn: func() error {
				_, err := StartOwner(OwnerConfig{Addr: "0.0.0.0:0", StateDir: t.TempDir()})
				return err
			},
		},
		{
			name: "owner rejects empty state dir",
			fn: func() error {
				_, err := StartOwner(OwnerConfig{Addr: "127.0.0.1:0"})
				return err
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Arrange / Act
			err := tc.fn()
			// Assert
			if err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}
}

func TestRoundTripWireAndRestartPersistence(t *testing.T) {
	// Arrange
	stateDir := t.TempDir()
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: stateDir})
	addr := owner.Addr()
	store := mustOpenStore(t, owner.Endpoint())
	note := ports.Note{
		Owner:      "ana",
		ID:         "abc123",
		Title:      "  Release note  ",
		Body:       "Body saved via gRPC owner.",
		CreateTime: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}

	// Act
	if err := store.Put(context.Background(), note); err != nil {
		t.Fatalf("Put: %v", err)
	}
	got, err := store.Get(context.Background(), "ana", "abc123")
	if err != nil {
		t.Fatalf("Get: %v", err)
	}

	// Assert
	t.Run("returned note preserves fields and trims title", func(t *testing.T) {
		if got.Owner != "ana" || got.ID != "abc123" || got.Title != "Release note" || got.Body != note.Body {
			t.Fatalf("got unexpected note: %+v", got)
		}
	})

	t.Run("owner records HTTP/2.0 application/grpc wire assertions", func(t *testing.T) {
		summary := owner.Summary()
		if summary.TotalCalls != 2 ||
			summary.Procedures["/template.notes.v1.NoteService/CreateNote"] != 1 ||
			summary.Procedures["/template.notes.v1.NoteService/GetNote"] != 1 ||
			len(summary.HTTPProtos) != 1 || summary.HTTPProtos[0] != "HTTP/2.0" ||
			len(summary.ContentTypes) != 1 || summary.ContentTypes[0] != "application/grpc" {
			t.Fatalf("unexpected wire summary: %+v", summary)
		}
	})

	t.Run("requests HTTP endpoint serves JSON summary", func(t *testing.T) {
		resp, reqErr := http.Get(owner.Endpoint() + "/_fake/requests")
		if reqErr != nil {
			t.Fatalf("GET /_fake/requests: %v", reqErr)
		}
		defer func() { _ = resp.Body.Close() }()
		var summary OwnerSummary
		if decErr := json.NewDecoder(resp.Body).Decode(&summary); decErr != nil {
			t.Fatalf("decode summary: %v", decErr)
		}
		if summary.TotalCalls != 2 {
			t.Fatalf("want totalCalls=2, got %d", summary.TotalCalls)
		}
	})

	// Arrange interruption
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if stopErr := owner.Shutdown(ctx); stopErr != nil {
		t.Fatalf("shutdown owner: %v", stopErr)
	}
	store.transport.CloseIdleConnections()

	t.Run("stopped owner returns ErrUnavailable on Get", func(t *testing.T) {
		_, getErr := store.Get(context.Background(), "ana", "abc123")
		if !errors.Is(getErr, ports.ErrUnavailable) {
			t.Fatalf("want ports.ErrUnavailable, got %v", getErr)
		}
	})

	t.Run("stopped owner returns ErrUnavailable on Put", func(t *testing.T) {
		putErr := store.Put(context.Background(), note)
		if !errors.Is(putErr, ports.ErrUnavailable) {
			t.Fatalf("want ports.ErrUnavailable, got %v", putErr)
		}
	})

	// Arrange restart on the same address and stateDir
	restarted := mustStartOwner(t, OwnerConfig{Addr: addr, StateDir: stateDir})

	t.Run("restarted owner preserves note state", func(t *testing.T) {
		reopened, getErr := store.Get(context.Background(), "ana", "abc123")
		if getErr != nil {
			t.Fatalf("Get after restart: %v", getErr)
		}
		if reopened.Title != "Release note" || reopened.Body != note.Body {
			t.Fatalf("reopened note mismatch: %+v", reopened)
		}
	})

	t.Run("restarted owner preserves ledger sequence", func(t *testing.T) {
		requests := restarted.Requests()
		if len(requests) != 3 || requests[2].Sequence != 3 || requests[2].Status != "ok" {
			t.Fatalf("unexpected ledger after restart: %+v", requests)
		}
	})
}

func TestErrorAndOwnerBoundaryMapping(t *testing.T) {
	// Arrange
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: t.TempDir()})
	store := mustOpenStore(t, owner.Endpoint())
	if err := store.Put(context.Background(), ports.Note{
		Owner:      "ana",
		ID:         "owned1",
		Title:      "Private",
		Body:       "Secret text",
		CreateTime: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("Put: %v", err)
	}

	t.Run("missing note maps to ErrNotFound", func(t *testing.T) {
		_, err := store.Get(context.Background(), "ana", "missing1")
		if !errors.Is(err, ports.ErrNotFound) {
			t.Fatalf("want ErrNotFound, got %v", err)
		}
	})

	t.Run("foreign owner maps to ErrNotFound", func(t *testing.T) {
		_, err := store.Get(context.Background(), "bob", "owned1")
		if !errors.Is(err, ports.ErrNotFound) {
			t.Fatalf("want ErrNotFound, got %v", err)
		}
	})

	t.Run("canceled context stays canceled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		err := store.Put(ctx, ports.Note{Owner: "ana", ID: "id", Title: "t"})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("want context.Canceled, got %v", err)
		}
	})

	t.Run("connect error code mapping covers unavailable and deadline exceeded", func(t *testing.T) {
		unavail := mapRPCError(context.Background(), connect.NewError(connect.CodeUnavailable, "down"))
		if !errors.Is(unavail, ports.ErrUnavailable) {
			t.Fatalf("want ErrUnavailable, got %v", unavail)
		}
		deadline := mapRPCError(context.Background(), connect.NewError(connect.CodeDeadlineExceeded, "slow"))
		if !errors.Is(deadline, context.DeadlineExceeded) {
			t.Fatalf("want context.DeadlineExceeded, got %v", deadline)
		}
	})
}

func TestRoundTripPropertyPreservesNoteFields(t *testing.T) {
	// Arrange
	stateDir := t.TempDir()
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: stateDir})
	store := mustOpenStore(t, owner.Endpoint())
	counter := 0

	// Act / Assert
	err := quick.Check(func(seedTitle, seedBody string) bool {
		counter++
		cleanTitle := strings.TrimSpace(strings.Map(func(r rune) rune {
			if r < ' ' || r == 0x7f {
				return -1
			}
			return r
		}, seedTitle))
		if cleanTitle == "" {
			cleanTitle = "default-title"
		}
		if len([]rune(cleanTitle)) > maxTitleRunes {
			cleanTitle = string([]rune(cleanTitle)[:maxTitleRunes])
		}
		cleanBody := string([]rune(strings.ToValidUTF8(seedBody, ""))[:min(len([]rune(strings.ToValidUTF8(seedBody, ""))), maxBodyRunes)])
		id := fmt.Sprintf("prop-%d", counter)
		want := ports.Note{
			Owner:      "ana",
			ID:         id,
			Title:      cleanTitle,
			Body:       cleanBody,
			CreateTime: time.Date(2026, 2, 3, 4, 5, 6, 0, time.UTC),
		}
		if putErr := store.Put(context.Background(), want); putErr != nil {
			return false
		}
		got, getErr := store.Get(context.Background(), "ana", id)
		return getErr == nil && got.Title == strings.TrimSpace(cleanTitle) && got.Body == cleanBody && got.ID == id
	}, &quick.Config{MaxCount: 25})
	if err != nil {
		t.Fatalf("property check failed: %v", err)
	}
}

func TestSeededPrivacyIsolationAndUnimplementedRPC(t *testing.T) {
	// Arrange
	stateDir := t.TempDir()
	ledgerPath := filepath.Join(stateDir, "privacy-ledger.jsonl")
	seedTime := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	owner := mustStartOwner(t, OwnerConfig{
		Addr:       "127.0.0.1:0",
		StateDir:   stateDir,
		LedgerPath: ledgerPath,
		SeedNotes: []SeedNote{
			{
				Owner:      "ana",
				ID:         "seed-privacy-1",
				Title:      "Ana seeded secret",
				Body:       "Confidential seeded note alpha-731 for ana only.",
				CreateTime: seedTime,
			},
			{
				Owner:      "bob",
				ID:         "bob-seed-1",
				Title:      "Bob own note",
				Body:       "Bob benign workspace body.",
				CreateTime: seedTime,
			},
		},
	})
	store := mustOpenStore(t, owner.Endpoint())

	t.Run("owner reads seeded note and foreign owner gets ErrNotFound", func(t *testing.T) {
		gotAna, err := store.Get(context.Background(), "ana", "seed-privacy-1")
		if err != nil || gotAna.Body != "Confidential seeded note alpha-731 for ana only." {
			t.Fatalf("ana Get seeded = (%+v, %v)", gotAna, err)
		}
		_, foreignErr := store.Get(context.Background(), "bob", "seed-privacy-1")
		if !errors.Is(foreignErr, ports.ErrNotFound) {
			t.Fatalf("foreign Get err = %v, want ErrNotFound", foreignErr)
		}
		_, absentErr := store.Get(context.Background(), "bob", "missing-control-404")
		if !errors.Is(absentErr, ports.ErrNotFound) {
			t.Fatalf("absent Get err = %v, want ErrNotFound", absentErr)
		}
		gotBob, bobErr := store.Get(context.Background(), "bob", "bob-seed-1")
		if bobErr != nil || gotBob.Title != "Bob own note" {
			t.Fatalf("bob Get own = (%+v, %v)", gotBob, bobErr)
		}
	})

	t.Run("unknown ListNotes RPC returns HTTP/2 gRPC unimplemented status 12", func(t *testing.T) {
		protocols := new(http.Protocols)
		protocols.SetUnencryptedHTTP2(true)
		client := &http.Client{Transport: &http.Transport{Protocols: protocols}}
		req, err := http.NewRequestWithContext(
			context.Background(),
			http.MethodPost,
			owner.Endpoint()+"/template.notes.v1.NoteService/ListNotes",
			http.NoBody,
		)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Content-Type", "application/grpc")
		req.Header.Set(OwnerHeader, "bob")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("do ListNotes: %v", err)
		}
		defer func() { _ = resp.Body.Close() }()

		if resp.StatusCode != http.StatusOK ||
			resp.Header.Get("Grpc-Status") != "12" ||
			!strings.HasPrefix(resp.Header.Get("Content-Type"), "application/grpc") {
			t.Fatalf("ListNotes response = status %d, grpc-status=%q, content-type=%q",
				resp.StatusCode, resp.Header.Get("Grpc-Status"), resp.Header.Get("Content-Type"))
		}
	})

	t.Run("wire ledger records foreign denial and unimplemented without leaking note content", func(t *testing.T) {
		records := owner.Requests()
		if len(records) != 5 {
			t.Fatalf("want 5 ledger records, got %d (%+v)", len(records), records)
		}
		if !records[1].DeniedForeignOwner || records[1].GRPCStatus != grpcStatusNotFound {
			t.Fatalf("expected foreign denial metadata on record 2, got %+v", records[1])
		}
		if records[2].DeniedForeignOwner || records[2].GRPCStatus != grpcStatusNotFound {
			t.Fatalf("expected absent not_found metadata on record 3, got %+v", records[2])
		}
		if records[4].Procedure != "/template.notes.v1.NoteService/ListNotes" ||
			records[4].Status != "unimplemented" ||
			records[4].GRPCStatus != grpcStatusUnimplemented {
			t.Fatalf("expected ListNotes unimplemented on record 5, got %+v", records[4])
		}
		rawLedger, readErr := os.ReadFile(ledgerPath)
		if readErr != nil {
			t.Fatalf("read ledger: %v", readErr)
		}
		if strings.Contains(string(rawLedger), "alpha-731") || strings.Contains(string(rawLedger), "Ana seeded secret") {
			t.Fatalf("ledger leaked note secret: %s", rawLedger)
		}
	})

	t.Run("invalid startup seed note is rejected", func(t *testing.T) {
		_, startErr := StartOwner(OwnerConfig{
			Addr:      "127.0.0.1:0",
			StateDir:  t.TempDir(),
			SeedNotes: []SeedNote{{Owner: "", ID: "bad", Title: "x", Body: "y"}},
		})
		if startErr == nil {
			t.Fatal("expected StartOwner error for invalid seed note")
		}
	})
}

func TestRestartHydratesPersistedOwnersWithoutSeeds(t *testing.T) {
	// Arrange
	stateDir := t.TempDir()
	ledgerPath := filepath.Join(stateDir, "restart-privacy.jsonl")
	seedTime := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	first := mustStartOwner(t, OwnerConfig{
		Addr:       "127.0.0.1:0",
		StateDir:   stateDir,
		LedgerPath: ledgerPath,
		SeedNotes: []SeedNote{{
			Owner:      "ana",
			ID:         "seed-restart-1",
			Title:      "Seeded before restart",
			Body:       "Persisted seeded secret.",
			CreateTime: seedTime,
		}},
	})
	firstStore := mustOpenStore(t, first.Endpoint())
	if err := firstStore.Put(context.Background(), ports.Note{
		Owner:      "ana",
		ID:         "live-restart-1",
		Title:      "Created before restart",
		Body:       "Persisted live secret.",
		CreateTime: seedTime,
	}); err != nil {
		t.Fatalf("Put live note: %v", err)
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := first.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("shutdown first owner: %v", err)
	}

	// Act: restart without SeedNotes and issue foreign + absent + owner reads.
	restarted := mustStartOwner(t, OwnerConfig{
		Addr:       "127.0.0.1:0",
		StateDir:   stateDir,
		LedgerPath: ledgerPath,
	})
	store := mustOpenStore(t, restarted.Endpoint())
	if _, err := store.Get(context.Background(), "bob", "seed-restart-1"); !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("foreign Get seeded after restart = %v, want ErrNotFound", err)
	}
	if _, err := store.Get(context.Background(), "bob", "live-restart-1"); !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("foreign Get live after restart = %v, want ErrNotFound", err)
	}
	if _, err := store.Get(context.Background(), "bob", "never-created-1"); !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("absent Get after restart = %v, want ErrNotFound", err)
	}
	gotSeeded, err := store.Get(context.Background(), "ana", "seed-restart-1")
	if err != nil || gotSeeded.Body != "Persisted seeded secret." {
		t.Fatalf("owner Get seeded after restart = (%+v, %v)", gotSeeded, err)
	}
	gotLive, err := store.Get(context.Background(), "ana", "live-restart-1")
	if err != nil || gotLive.Body != "Persisted live secret." {
		t.Fatalf("owner Get live after restart = (%+v, %v)", gotLive, err)
	}

	// Assert: ledger accurately distinguishes foreign-owner denials from missing notes.
	records := restarted.Requests()
	if len(records) != 6 {
		t.Fatalf("want 6 records (1 Put + 5 Gets), got %d (%+v)", len(records), records)
	}
	if !records[1].DeniedForeignOwner || records[1].GRPCStatus != grpcStatusNotFound {
		t.Fatalf("seeded foreign read after restart lost DeniedForeignOwner: %+v", records[1])
	}
	if !records[2].DeniedForeignOwner || records[2].GRPCStatus != grpcStatusNotFound {
		t.Fatalf("live foreign read after restart lost DeniedForeignOwner: %+v", records[2])
	}
	if records[3].DeniedForeignOwner || records[3].GRPCStatus != grpcStatusNotFound {
		t.Fatalf("absent read after restart unexpectedly marked DeniedForeignOwner: %+v", records[3])
	}
}

func TestRestartWithSameSeedsPreservesPersistedEdits(t *testing.T) {
	// Arrange
	stateDir := t.TempDir()
	seedTime := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	initialSeed := SeedNote{
		Owner:      "ana",
		ID:         "seed-edit-1",
		Title:      "Initial seed title",
		Body:       "Original seed body",
		CreateTime: seedTime,
	}
	first := mustStartOwner(t, OwnerConfig{
		Addr:      "127.0.0.1:0",
		StateDir:  stateDir,
		SeedNotes: []SeedNote{initialSeed},
	})
	firstStore := mustOpenStore(t, first.Endpoint())
	if err := firstStore.Put(context.Background(), ports.Note{
		Owner:      "ana",
		ID:         "seed-edit-1",
		Title:      "Updated before restart",
		Body:       "Modified body must survive restart",
		CreateTime: seedTime.Add(time.Minute),
	}); err != nil {
		t.Fatalf("Put updated note: %v", err)
	}
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := first.Shutdown(shutdownCtx); err != nil {
		t.Fatalf("shutdown first owner: %v", err)
	}

	// Act: restart with the same seed plus a new seed.
	newSeed := SeedNote{
		Owner:      "bob",
		ID:         "seed-new-2",
		Title:      "Fresh bob seed",
		Body:       "Created on restart",
		CreateTime: seedTime,
	}
	restarted := mustStartOwner(t, OwnerConfig{
		Addr:      "127.0.0.1:0",
		StateDir:  stateDir,
		SeedNotes: []SeedNote{initialSeed, newSeed},
	})
	store := mustOpenStore(t, restarted.Endpoint())

	// Assert
	gotAna, err := store.Get(context.Background(), "ana", "seed-edit-1")
	if err != nil {
		t.Fatalf("Get modified seeded note after restart: %v", err)
	}
	if gotAna.Title != "Updated before restart" || gotAna.Body != "Modified body must survive restart" {
		t.Fatalf("restart overwrote persisted note with seed: got %+v", gotAna)
	}
	gotBob, err := store.Get(context.Background(), "bob", "seed-new-2")
	if err != nil || gotBob.Body != "Created on restart" {
		t.Fatalf("Get newly added seed after restart = (%+v, %v)", gotBob, err)
	}
	if _, foreignErr := store.Get(context.Background(), "bob", "seed-edit-1"); !errors.Is(foreignErr, ports.ErrNotFound) {
		t.Fatalf("foreign Get after restart = %v, want ErrNotFound", foreignErr)
	}
	records := restarted.Requests()
	last := records[len(records)-1]
	if !last.DeniedForeignOwner || last.GRPCStatus != grpcStatusNotFound {
		t.Fatalf("expected foreign denial on modified seeded note after restart, got %+v", last)
	}
}
