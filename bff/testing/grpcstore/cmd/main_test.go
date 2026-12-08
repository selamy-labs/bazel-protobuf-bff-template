package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"example.com/bfftemplate/bff/ports"
	"example.com/bfftemplate/bff/testing/grpcstore"
)

func TestRunCLIValidationAndReadyShutdown(t *testing.T) {
	t.Run("missing flags returns usage exit code 2", func(t *testing.T) {
		// Arrange
		var out, errBuf bytes.Buffer
		// Act
		code := run(context.Background(), []string{"--addr=127.0.0.1:0"}, &out, &errBuf)
		// Assert
		if code != 2 {
			t.Fatalf("want exit 2, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("invalid flag returns usage exit code 2", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{"--unknown-flag"}, &out, &errBuf)
		if code != 2 {
			t.Fatalf("want exit 2, got %d", code)
		}
	})

	t.Run("missing bff-token returns usage exit code 2", func(t *testing.T) {
		t.Setenv("BFF_CALLER_TOKEN", "")
		var out, errBuf bytes.Buffer
		if code := run(context.Background(), []string{"--addr=127.0.0.1:0", "--state-dir=" + t.TempDir()}, &out, &errBuf); code != 2 || !strings.Contains(errBuf.String(), "--bff-token") {
			t.Fatalf("want exit 2 naming --bff-token, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("non-loopback address fails with exit 1", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		if code := run(context.Background(), []string{"--addr=0.0.0.0:0", "--state-dir=" + t.TempDir(), "--bff-token=tok"}, &out, &errBuf); code != 1 {
			t.Fatalf("want exit 1, got %d", code)
		}
	})

	t.Run("invalid seed-json returns usage exit code 2", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{
			"--addr=127.0.0.1:0",
			"--state-dir=" + t.TempDir(),
			"--bff-token=tok",
			"--seed-json=not-json",
		}, &out, &errBuf)
		if code != 2 {
			t.Fatalf("want exit 2, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("valid flags and seed-json emit ready JSON, accept BFF grpcstore traffic, and shut down cleanly", func(t *testing.T) {
		const token = "cli-bff-caller-token"
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		pr, pw := io.Pipe()
		var errBuf bytes.Buffer
		done := make(chan int, 1)
		go func() {
			defer func() { _ = pw.Close() }()
			done <- run(ctx, []string{
				"--addr=127.0.0.1:0",
				"--state-dir=" + t.TempDir(),
				"--bff-token=" + token,
				`--seed-json=[{"owner":"ana","id":"seed-1","title":"Seeded","body":"Body"}]`,
			}, pw, &errBuf)
		}()
		readyLine, readErr := bufio.NewReader(pr).ReadString('\n')
		var ready map[string]string
		if readErr != nil || json.Unmarshal([]byte(strings.TrimSpace(readyLine)), &ready) != nil || ready["event"] != "ready" || ready["profile"] != "fake-notes-grpc" || ready["endpoint"] == "" || strings.Contains(readyLine, token) {
			cancel()
			t.Fatalf("unexpected ready payload %q (err=%v stderr=%s)", readyLine, readErr, errBuf.String())
		}
		store, err := grpcstore.Open(ready["endpoint"], token)
		var seeded, got ports.Note
		if err == nil {
			seeded, err = store.Get(context.Background(), "ana", "seed-1")
		}
		if err == nil {
			if err = store.Put(context.Background(), ports.Note{Owner: "ana", ID: "cli-1", Title: "CLI", Body: "ok", CreateTime: time.Now().UTC()}); err == nil {
				got, err = store.Get(context.Background(), "ana", "cli-1")
			}
		}
		cancel()
		_ = pr.Close()
		if code := <-done; err != nil || seeded.Title != "Seeded" || got.Title != "CLI" || code != 0 {
			t.Fatalf("CLI round-trip seeded=%+v got=(%+v, %v), exit=%d (%s)", seeded, got, err, code, errBuf.String())
		}
	})
}
