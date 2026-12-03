package notesprivacy

import (
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/gif"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/ports"
	"example.com/bfftemplate/bff/ports/porttest"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestGRPCStoreContract(t *testing.T) {
	porttest.Run(t, func(t *testing.T) ports.Store {
		t.Helper()
		owner, err := StartFakeOwner(OwnerConfig{})
		if err != nil {
			t.Fatalf("StartFakeOwner() error = %v", err)
		}
		store, storeErr := NewGRPCStore(owner.URL())
		if storeErr != nil {
			if closeErr := owner.Close(); closeErr != nil {
				t.Logf("owner.Close() cleanup error = %v", closeErr)
			}
			t.Fatalf("NewGRPCStore() error = %v", storeErr)
		}
		t.Cleanup(func() {
			store.CloseIdleConnections()
			if closeErr := owner.Close(); closeErr != nil {
				t.Fatalf("owner.Close() error = %v", closeErr)
			}
		})
		return store
	})
}

func TestSeededOwnerReadAndSecondIdentityRefusal(t *testing.T) {
	seedTime := time.Date(2026, time.November, 28, 12, 0, 0, 0, time.UTC)
	owner, err := StartFakeOwner(OwnerConfig{
		Clock: func() time.Time { return seedTime },
		Initial: []SeedNote{
			{
				Owner:      "ana",
				ID:         "seed-privacy-1",
				Title:      "Ana private seeded note",
				Body:       "Owner secret alpha-731",
				CreateTime: seedTime,
			},
			{
				Owner:      "bob",
				ID:         "bob-seed-1",
				Title:      "Bob own note",
				Body:       "Bob benign body",
				CreateTime: seedTime,
			},
		},
	})
	if err != nil {
		t.Fatalf("StartFakeOwner() error = %v", err)
	}
	defer func() {
		if closeErr := owner.Close(); closeErr != nil {
			t.Fatalf("owner.Close() error = %v", closeErr)
		}
	}()

	store, storeErr := NewGRPCStore(owner.URL())
	if storeErr != nil {
		t.Fatalf("NewGRPCStore() error = %v", storeErr)
	}
	defer store.CloseIdleConnections()

	ctx := context.Background()
	gotSeeded, getErr := store.Get(ctx, "ana", "seed-privacy-1")
	if getErr != nil {
		t.Fatalf("ana Get seeded error = %v", getErr)
	}
	if gotSeeded.Title != "Ana private seeded note" || gotSeeded.Body != "Owner secret alpha-731" {
		t.Fatalf("unexpected seeded note: %+v", gotSeeded)
	}

	_, foreignErr := store.Get(ctx, "bob", "seed-privacy-1")
	if !errors.Is(foreignErr, ports.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for foreign owner read, got %v", foreignErr)
	}
	_, absentErr := store.Get(ctx, "bob", "missing-note-404")
	if !errors.Is(absentErr, ports.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for absent note read, got %v", absentErr)
	}

	gotBob, bobErr := store.Get(ctx, "bob", "bob-seed-1")
	if bobErr != nil || gotBob.Title != "Bob own note" {
		t.Fatalf("expected bob own note readable, got %+v, err=%v", gotBob, bobErr)
	}

	events := owner.Events()
	if len(events) != 4 {
		t.Fatalf("expected 4 wire events, got %d (%+v)", len(events), events)
	}
	for _, ev := range events {
		if ev.Protocol != "grpc" || ev.HTTPProto != "HTTP/2.0" || ev.ContentType != grpcContentType {
			t.Fatalf("unexpected non-gRPC HTTP/2 wire event: %+v", ev)
		}
	}
	if !events[1].DeniedForeignOwner || events[1].GRPCStatus != 5 || events[1].ConnectCode != "not_found" {
		t.Fatalf("expected foreign-owner denial ledger record, got %+v", events[1])
	}
	if events[2].DeniedForeignOwner {
		t.Fatalf("absent note probe must not mark DeniedForeignOwner: %+v", events[2])
	}
}

func TestFakeOwnerUnimplementedListAndDirectRPCValidation(t *testing.T) {
	wirePath := filepath.Join(t.TempDir(), "wire.jsonl")
	owner, err := StartFakeOwner(OwnerConfig{WireLogPath: wirePath})
	if err != nil {
		t.Fatalf("StartFakeOwner() error = %v", err)
	}
	defer func() {
		if closeErr := owner.Close(); closeErr != nil {
			t.Fatalf("owner.Close() error = %v", closeErr)
		}
	}()

	var protos http.Protocols
	protos.SetUnencryptedHTTP2(true)
	httpClient := &http.Client{Transport: &http.Transport{Protocols: &protos}}

	req, reqErr := http.NewRequest(
		http.MethodPost,
		owner.URL()+"/template.notes.v1.NoteService/ListNotes",
		strings.NewReader(""),
	)
	if reqErr != nil {
		t.Fatalf("http.NewRequest() error = %v", reqErr)
	}
	req.Header.Set("Content-Type", grpcContentType)
	req.Header.Set("Authorization", authBearerPrefix+"bob")

	resp, doErr := httpClient.Do(req)
	if doErr != nil {
		t.Fatalf("httpClient.Do() error = %v", doErr)
	}
	_, drainErr := io.Copy(io.Discard, resp.Body)
	closeErr := resp.Body.Close()
	if drainErr != nil || closeErr != nil {
		t.Fatalf("resp.Body drain/close error = %v / %v", drainErr, closeErr)
	}
	grpcStatus := resp.Trailer.Get("Grpc-Status")
	if grpcStatus == "" {
		grpcStatus = resp.Header.Get("Grpc-Status")
	}
	if resp.Proto != "HTTP/2.0" || grpcStatus != "12" {
		t.Fatalf("expected HTTP/2.0 gRPC status 12 for ListNotes, got proto=%q grpc-status=%q",
			resp.Proto, grpcStatus)
	}

	jsonReq, jsonReqErr := http.NewRequest(
		http.MethodPost,
		owner.URL()+"/template.notes.v1.NoteService/ListNotes",
		strings.NewReader("{}"),
	)
	if jsonReqErr != nil {
		t.Fatalf("http.NewRequest() json error = %v", jsonReqErr)
	}
	jsonReq.Header.Set("Content-Type", "application/json")
	jsonReq.Header.Set("Authorization", authBearerPrefix+"bob")
	jsonResp, jsonDoErr := httpClient.Do(jsonReq)
	if jsonDoErr != nil {
		t.Fatalf("json ListNotes error = %v", jsonDoErr)
	}
	_, jsonDrainErr := io.Copy(io.Discard, jsonResp.Body)
	jsonCloseErr := jsonResp.Body.Close()
	if jsonDrainErr != nil || jsonCloseErr != nil || jsonResp.StatusCode != http.StatusNotImplemented {
		t.Fatalf("unexpected json ListNotes status=%d err=%v/%v", jsonResp.StatusCode, jsonDrainErr, jsonCloseErr)
	}

	connTransport := connecthttp.NewTransport(httpClient, owner.URL(), connecthttp.WithGRPC())
	rpcClient := notesv1connect.NewNoteServiceClient(connect.NewClient(connTransport))

	_, unauthErr := rpcClient.CreateNote(context.Background(), &notesv1.CreateNoteRequest{
		Note: &notesv1.Note{Title: "No token"},
	})
	if connect.CodeOf(unauthErr) != connect.CodeUnauthenticated {
		t.Fatalf("expected unauthenticated create, got %v", unauthErr)
	}
	_, unauthGetErr := rpcClient.GetNote(context.Background(), &notesv1.GetNoteRequest{Name: "notes/x"})
	if connect.CodeOf(unauthGetErr) != connect.CodeUnauthenticated {
		t.Fatalf("expected unauthenticated get, got %v", unauthGetErr)
	}

	authCtx, callInfo := connect.NewClientContext(context.Background())
	callInfo.RequestHeader().Set("Authorization", authBearerPrefix+"ana")
	_, emptyTitleErr := rpcClient.CreateNote(authCtx, &notesv1.CreateNoteRequest{
		Note: &notesv1.Note{Title: "   "},
	})
	if connect.CodeOf(emptyTitleErr) != connect.CodeInvalidArgument {
		t.Fatalf("expected invalid_argument on blank title, got %v", emptyTitleErr)
	}
	created, createErr := rpcClient.CreateNote(authCtx, &notesv1.CreateNoteRequest{
		Note: &notesv1.Note{
			Title:      "Auto ID note",
			Body:       "body",
			CreateTime: timestamppb.New(time.Now().UTC()),
		},
	})
	if createErr != nil || !strings.HasPrefix(created.GetNote().GetName(), "notes/owner-note-") {
		t.Fatalf("unexpected auto-ID create result: %+v, err=%v", created, createErr)
	}

	for _, badName := range []string{"missing-prefix", "notes/", "notes/%ZZ"} {
		_, badGetErr := rpcClient.GetNote(authCtx, &notesv1.GetNoteRequest{Name: badName})
		if connect.CodeOf(badGetErr) != connect.CodeInvalidArgument {
			t.Fatalf("expected invalid_argument on malformed note name %q, got %v", badName, badGetErr)
		}
	}

	rawLog, readErr := os.ReadFile(wirePath)
	if readErr != nil {
		t.Fatalf("ReadFile(wirePath) error = %v", readErr)
	}
	lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
	if len(lines) < 4 {
		t.Fatalf("expected >=4 JSONL wire events, got %d", len(lines))
	}
	var first WireEvent
	if unmarshalErr := json.Unmarshal([]byte(lines[0]), &first); unmarshalErr != nil {
		t.Fatalf("json.Unmarshal(lines[0]) error = %v", unmarshalErr)
	}
	if first.Procedure != "/template.notes.v1.NoteService/ListNotes" || first.GRPCStatus != 12 {
		t.Fatalf("unexpected ListNotes wire log record: %+v", first)
	}
}

func TestStoreValidationAndUnavailableMapping(t *testing.T) {
	if _, err := NewGRPCStore("://bad-url"); err == nil {
		t.Fatal("expected error for invalid URL")
	}
	if _, err := StartFakeOwner(OwnerConfig{Initial: []SeedNote{{Owner: "", ID: "bad"}}}); err == nil {
		t.Fatal("expected error for invalid seed note")
	}

	owner, err := StartFakeOwner(OwnerConfig{})
	if err != nil {
		t.Fatalf("StartFakeOwner() error = %v", err)
	}
	store, storeErr := NewGRPCStore(owner.URL())
	if storeErr != nil {
		if closeErr := owner.Close(); closeErr != nil {
			t.Logf("owner.Close() cleanup error = %v", closeErr)
		}
		t.Fatalf("NewGRPCStore() error = %v", storeErr)
	}
	defer store.CloseIdleConnections()

	if badPut := store.Put(context.Background(), ports.Note{Owner: "", ID: "n1", Title: "x"}); badPut == nil {
		t.Fatal("expected error on Put with empty owner")
	}
	if _, badGet := store.Get(context.Background(), "", "n1"); !errors.Is(badGet, ports.ErrNotFound) {
		t.Fatalf("expected ErrNotFound on Get with empty owner, got %v", badGet)
	}

	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if cancelErr := store.Put(canceledCtx, ports.Note{Owner: "ana", ID: "n1", Title: "x"}); !errors.Is(cancelErr, context.Canceled) {
		t.Fatalf("expected context.Canceled on Put, got %v", cancelErr)
	}

	if closeErr := owner.Close(); closeErr != nil {
		t.Fatalf("owner.Close() error = %v", closeErr)
	}
	if putUnavailErr := store.Put(context.Background(), ports.Note{Owner: "ana", ID: "n2", Title: "down"}); !errors.Is(putUnavailErr, ports.ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable when owner is stopped, got %v", putUnavailErr)
	}
	if _, getUnavailErr := store.Get(context.Background(), "ana", "n2"); !errors.Is(getUnavailErr, ports.ErrUnavailable) {
		t.Fatalf("expected ErrUnavailable on Get when owner is stopped, got %v", getUnavailErr)
	}
}

func TestRenderEvidenceGIFAndBrightRatio(t *testing.T) {
	framesDir := t.TempDir()
	gifPath := filepath.Join(t.TempDir(), "notes-privacy.gif")
	if _, err := RenderEvidenceGIF(framesDir, gifPath, 0); err == nil {
		t.Fatal("expected error for empty frames dir")
	}

	for idx := 0; idx < 22; idx++ {
		img := image.NewRGBA(image.Rect(0, 0, 20, 20))
		for y := 0; y < 20; y++ {
			for x := 0; x < 20; x++ {
				if x < 10 && y < 10 {
					img.Set(x, y, color.RGBA{R: 245, G: 245, B: 245, A: 255})
				} else {
					img.Set(x, y, color.RGBA{R: 20, G: 25, B: 30, A: 255})
				}
			}
		}
		frameFile := filepath.Join(framesDir, "frame-"+string(rune('a'+idx/26))+string(rune('a'+idx%26))+".png")
		out, createErr := os.Create(frameFile)
		if createErr != nil {
			t.Fatalf("os.Create() error = %v", createErr)
		}
		encErr := png.Encode(out, img)
		closeErr := out.Close()
		if encErr != nil || closeErr != nil {
			t.Fatalf("encode/close frame error = %v / %v", encErr, closeErr)
		}
	}

	report, err := RenderEvidenceGIF(framesDir, gifPath, 8)
	if err != nil {
		t.Fatalf("RenderEvidenceGIF() error = %v", err)
	}
	if report.FrameCount != 22 || report.BrightRatio < 0.24 || report.BrightRatio > 0.26 {
		t.Fatalf("unexpected media report: %+v", report)
	}
	file, openErr := os.Open(gifPath)
	if openErr != nil {
		t.Fatalf("os.Open(gifPath) error = %v", openErr)
	}
	decoded, decErr := gif.DecodeAll(file)
	closeErr := file.Close()
	if decErr != nil || closeErr != nil {
		t.Fatalf("gif decode/close error = %v / %v", decErr, closeErr)
	}
	if len(decoded.Image) != 22 {
		t.Fatalf("expected 22 decoded GIF frames, got %d", len(decoded.Image))
	}
	sampled := sampleFrames(make([]string, 120), 45)
	if len(sampled) != 45 {
		t.Fatalf("expected 45 sampled frames, got %d", len(sampled))
	}
}
