package grpcstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/quick"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"

	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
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

func mustOpenStore(t *testing.T, endpoint, callerToken string) *Store {
	t.Helper()
	store, err := Open(endpoint, callerToken)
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
				_, err := Open("https://127.0.0.1:8080", "tok")
				return err
			},
		},
		{
			name: "open rejects non-loopback host",
			fn: func() error {
				_, err := Open("http://example.com:8080", "tok")
				return err
			},
		},
		{
			name: "open rejects path",
			fn: func() error {
				_, err := Open("http://127.0.0.1:8080/extra", "tok")
				return err
			},
		},
		{
			name: "owner rejects non-loopback listen addr",
			fn: func() error {
				_, err := StartOwner(OwnerConfig{Addr: "0.0.0.0:0", StateDir: t.TempDir(), CallerToken: "tok"})
				return err
			},
		},
		{
			name: "owner rejects empty state dir",
			fn: func() error {
				_, err := StartOwner(OwnerConfig{Addr: "127.0.0.1:0", CallerToken: "tok"})
				return err
			},
		},
		{"open rejects empty caller token", func() error { _, err := Open("http://127.0.0.1:8080", ""); return err }},
		{"owner rejects empty caller token", func() error {
			_, err := StartOwner(OwnerConfig{Addr: "127.0.0.1:0", StateDir: t.TempDir()})
			return err
		}},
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
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: stateDir, CallerToken: "test-bff-caller-token"})
	addr := owner.Addr()
	token := owner.CallerToken()
	store := mustOpenStore(t, owner.Endpoint(), token)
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
	restarted := mustStartOwner(t, OwnerConfig{Addr: addr, StateDir: stateDir, CallerToken: token})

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
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: t.TempDir(), CallerToken: "test-bff-caller-token"})
	store := mustOpenStore(t, owner.Endpoint(), owner.CallerToken())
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
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: stateDir, CallerToken: "test-bff-caller-token"})
	store := mustOpenStore(t, owner.Endpoint(), owner.CallerToken())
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
		Addr:        "127.0.0.1:0",
		StateDir:    stateDir,
		LedgerPath:  ledgerPath,
		CallerToken: "test-bff-caller-token",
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
	store := mustOpenStore(t, owner.Endpoint(), owner.CallerToken())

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
			Addr:        "127.0.0.1:0",
			StateDir:    t.TempDir(),
			CallerToken: "test-bff-caller-token",
			SeedNotes:   []SeedNote{{Owner: "", ID: "bad", Title: "x", Body: "y"}},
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
		Addr:        "127.0.0.1:0",
		StateDir:    stateDir,
		LedgerPath:  ledgerPath,
		CallerToken: "test-bff-caller-token",
		SeedNotes: []SeedNote{{
			Owner:      "ana",
			ID:         "seed-restart-1",
			Title:      "Seeded before restart",
			Body:       "Persisted seeded secret.",
			CreateTime: seedTime,
		}},
	})
	firstStore := mustOpenStore(t, first.Endpoint(), first.CallerToken())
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
		Addr:        "127.0.0.1:0",
		StateDir:    stateDir,
		LedgerPath:  ledgerPath,
		CallerToken: "test-bff-caller-token",
	})
	store := mustOpenStore(t, restarted.Endpoint(), restarted.CallerToken())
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
		Addr:        "127.0.0.1:0",
		StateDir:    stateDir,
		CallerToken: "test-bff-caller-token",
		SeedNotes:   []SeedNote{initialSeed},
	})
	firstStore := mustOpenStore(t, first.Endpoint(), first.CallerToken())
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
		Addr:        "127.0.0.1:0",
		StateDir:    stateDir,
		CallerToken: "test-bff-caller-token",
		SeedNotes:   []SeedNote{initialSeed, newSeed},
	})
	store := mustOpenStore(t, restarted.Endpoint(), restarted.CallerToken())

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

func TestDirectClientCallsToOwnerAreRefused(t *testing.T) {
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: t.TempDir(), CallerToken: "test-bff-caller-token"})
	bffStore := mustOpenStore(t, owner.Endpoint(), owner.CallerToken())
	if err := bffStore.Put(context.Background(), ports.Note{Owner: "ana", ID: "bff-only-1", Title: "Seed", Body: "ok", CreateTime: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	protocols := new(http.Protocols)
	protocols.SetUnencryptedHTTP2(true)
	direct := notesv1connect.NewNoteServiceClient(connect.NewClient(connecthttp.NewTransport(&http.Client{Transport: &http.Transport{Protocols: protocols}}, owner.Endpoint(), connecthttp.WithGRPC())))
	for _, tc := range []struct {
		hdr  map[string]string
		code connect.Code
	}{
		{map[string]string{OwnerHeader: "ana"}, connect.CodeUnauthenticated},
		{map[string]string{OwnerHeader: "ana", CallerTokenHeader: "wrong"}, connect.CodeUnauthenticated},
		{map[string]string{OwnerHeader: "ana", CallerTokenHeader: owner.CallerToken(), "Authorization": "Bearer test-identity.ana"}, connect.CodePermissionDenied},
	} {
		ctx, info := connect.NewClientContext(context.Background())
		for k, v := range tc.hdr {
			info.RequestHeader().Set(k, v)
		}
		_, getErr := direct.GetNote(ctx, &notesv1.GetNoteRequest{Name: "notes/bff-only-1"})
		_, putErr := direct.CreateNote(ctx, &notesv1.CreateNoteRequest{Note: &notesv1.Note{Name: "notes/direct-forbidden", Title: "Bypass"}})
		if connect.CodeOf(getErr) != tc.code || connect.CodeOf(putErr) != tc.code {
			t.Fatalf("direct owner calls got (%v, %v), want %v", getErr, putErr, tc.code)
		}
	}
	if _, err := bffStore.Get(context.Background(), "ana", "direct-forbidden"); !errors.Is(err, ports.ErrNotFound) {
		t.Fatalf("direct CreateNote leaked: %v", err)
	}
}

func startHungPeer(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen hung peer: %v", err)
	}
	var mu sync.Mutex
	var conns []net.Conn
	t.Cleanup(func() {
		_ = ln.Close()
		mu.Lock()
		defer mu.Unlock()
		for _, conn := range conns {
			_ = conn.Close()
		}
	})
	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			mu.Lock()
			conns = append(conns, conn)
			mu.Unlock()
		}
	}()
	return "http://" + ln.Addr().String()
}

func TestOpenSetsDefaultCallTimeout(t *testing.T) {
	// Arrange / Act
	store := mustOpenStore(t, "http://127.0.0.1:8080", "tok")

	// Assert
	if store.callTimeout != 5*time.Second {
		t.Fatalf("store.callTimeout = %v, want %v", store.callTimeout, 5*time.Second)
	}
}

func TestCallDeadlineCapsAtStoreTimeoutOrEarlierParent(t *testing.T) {
	// Arrange
	store := mustOpenStore(t, "http://127.0.0.1:8080", "tok")
	cases := []struct {
		name      string
		parentTTL time.Duration
		expectCap bool
	}{
		{name: "no parent deadline uses store cap"},
		{name: "later parent deadline is capped at store timeout", parentTTL: time.Hour, expectCap: true},
		{name: "earlier parent deadline is preserved", parentTTL: 200 * time.Millisecond},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			parent := context.Background()
			var parentDeadline time.Time
			if tc.parentTTL > 0 {
				var cancelParent context.CancelFunc
				parent, cancelParent = context.WithTimeout(parent, tc.parentTTL)
				defer cancelParent()
				parentDeadline, _ = parent.Deadline()
			}

			// Act
			before := time.Now()
			callCtx, cancel := store.withCallDeadline(parent)
			defer cancel()
			after := time.Now()
			gotDeadline, ok := callCtx.Deadline()

			// Assert
			if !ok {
				t.Fatal("expected deadline on call context")
			}
			if tc.parentTTL > 0 && !tc.expectCap {
				if !gotDeadline.Equal(parentDeadline) {
					t.Fatalf("got deadline %v, want parent deadline %v", gotDeadline, parentDeadline)
				}
				return
			}
			if tc.expectCap && !gotDeadline.Before(parentDeadline) {
				t.Fatalf("got deadline %v, want strictly before later parent deadline %v", gotDeadline, parentDeadline)
			}
			minWant := before.Add(4500 * time.Millisecond)
			maxWant := after.Add(5 * time.Second)
			if gotDeadline.Before(minWant) || gotDeadline.After(maxWant) {
				t.Fatalf("got deadline %v outside [%v, %v]", gotDeadline, minWant, maxWant)
			}
		})
	}
}

func TestHungPeerReleasesCallerOnDeadline(t *testing.T) {
	// Arrange
	endpoint := startHungPeer(t)
	cases := []struct {
		name        string
		callTimeout time.Duration
		parentTTL   time.Duration
		op          func(context.Context, *Store) error
	}{
		{
			name:        "Put capped by store call timeout",
			callTimeout: 80 * time.Millisecond,
			op: func(ctx context.Context, s *Store) error {
				return s.Put(ctx, ports.Note{Owner: "ana", ID: "hung-put", Title: "t", Body: "b"})
			},
		},
		{
			name:        "Get capped by store call timeout",
			callTimeout: 80 * time.Millisecond,
			op: func(ctx context.Context, s *Store) error {
				_, err := s.Get(ctx, "ana", "hung-get")
				return err
			},
		},
		{
			name:      "Put honors earlier parent deadline",
			parentTTL: 80 * time.Millisecond,
			op: func(ctx context.Context, s *Store) error {
				return s.Put(ctx, ports.Note{Owner: "ana", ID: "hung-parent-put", Title: "t", Body: "b"})
			},
		},
		{
			name:      "Get honors earlier parent deadline",
			parentTTL: 80 * time.Millisecond,
			op: func(ctx context.Context, s *Store) error {
				_, err := s.Get(ctx, "ana", "hung-parent-get")
				return err
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store := mustOpenStore(t, endpoint, "tok")
			t.Cleanup(store.transport.CloseIdleConnections)
			if tc.callTimeout > 0 {
				store.callTimeout = tc.callTimeout
			}
			ctx := context.Background()
			if tc.parentTTL > 0 {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, tc.parentTTL)
				defer cancel()
			}

			// Act
			start := time.Now()
			err := tc.op(ctx, store)
			elapsed := time.Since(start)

			// Assert
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("err = %v, want context.DeadlineExceeded", err)
			}
			if elapsed >= 2*time.Second {
				t.Fatalf("call blocked for %v, expected release under 2s", elapsed)
			}
		})
	}
}

func TestStorePutIfAbsent(t *testing.T) {
	owner := mustStartOwner(t, OwnerConfig{Addr: "127.0.0.1:0", StateDir: t.TempDir(), CallerToken: "tok"})
	store := mustOpenStore(t, owner.Endpoint(), owner.CallerToken())
	t.Cleanup(store.transport.CloseIdleConnections)
	first := ports.Note{Owner: "ana", ID: "idem-1", Title: "First", Body: "ok", CreateTime: time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC)}
	if err := store.PutIfAbsent(context.Background(), first); err != nil {
		t.Fatalf("initial PutIfAbsent: %v", err)
	}
	err := store.PutIfAbsent(context.Background(), ports.Note{Owner: "ana", ID: "idem-1", Title: "Second", Body: "no"})
	if !errors.Is(err, ports.ErrAlreadyExists) {
		t.Fatalf("duplicate PutIfAbsent: got %v, want %v", err, ports.ErrAlreadyExists)
	}
	got, err := store.Get(context.Background(), "ana", "idem-1")
	if err != nil || got != first {
		t.Fatalf("Get after duplicate PutIfAbsent: got %+v (%v), want %+v", got, err, first)
	}
}
