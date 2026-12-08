package main

import (
	"bytes"
	"context"
	"encoding/json"
	"strings"
	"testing"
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

	t.Run("non-loopback address fails with exit 1", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{"--addr=0.0.0.0:0", "--state-dir=" + t.TempDir()}, &out, &errBuf)
		if code != 1 {
			t.Fatalf("want exit 1, got %d", code)
		}
	})

	t.Run("invalid seed-json returns usage exit code 2", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{
			"--addr=127.0.0.1:0",
			"--state-dir=" + t.TempDir(),
			"--seed-json=not-json",
		}, &out, &errBuf)
		if code != 2 {
			t.Fatalf("want exit 2, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("valid flags and seed-json emit ready JSON and shut down cleanly on context cancel", func(t *testing.T) {
		// Arrange
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var out, errBuf bytes.Buffer

		// Act
		code := run(ctx, []string{
			"--addr=127.0.0.1:0",
			"--state-dir=" + t.TempDir(),
			`--seed-json=[{"owner":"ana","id":"seed-1","title":"Seeded","body":"Body"}]`,
		}, &out, &errBuf)

		// Assert
		if code != 0 {
			t.Fatalf("want exit 0, got %d (%s)", code, errBuf.String())
		}
		var ready map[string]string
		if err := json.Unmarshal([]byte(strings.TrimSpace(out.String())), &ready); err != nil {
			t.Fatalf("invalid ready JSON %q: %v", out.String(), err)
		}
		if ready["event"] != "ready" || ready["profile"] != "fake-notes-grpc" || ready["endpoint"] == "" {
			t.Fatalf("unexpected ready payload: %+v", ready)
		}
	})
}
