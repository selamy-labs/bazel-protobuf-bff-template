package grpcstore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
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
