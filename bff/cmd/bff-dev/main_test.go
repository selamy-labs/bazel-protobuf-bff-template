package main

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"strings"
	"testing"

	"example.com/bfftemplate/bff/testing/grpcstore"
)

func TestOpenStoreVariants(t *testing.T) {
	t.Run("memory opens cleanly", func(t *testing.T) {
		store, err := openStore("memory", "", "", "")
		if err != nil || store == nil {
			t.Fatalf("want store, got %v, %v", store, err)
		}
	})

	t.Run("local requires data-dir", func(t *testing.T) {
		if _, err := openStore("local", "", "", ""); err == nil {
			t.Fatal("expected error for missing --data-dir")
		}
	})

	t.Run("local opens valid dir", func(t *testing.T) {
		if _, err := openStore("local", t.TempDir(), "", ""); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("grpc requires grpc-endpoint", func(t *testing.T) {
		if _, err := openStore("grpc", "", "", "tok"); err == nil {
			t.Fatal("expected error for missing --grpc-endpoint")
		}
	})

	t.Run("grpc requires grpc-token", func(t *testing.T) {
		if _, err := openStore("grpc", "", "http://127.0.0.1:9090", ""); err == nil {
			t.Fatal("expected error for missing --grpc-token")
		}
	})

	t.Run("grpc opens loopback endpoint", func(t *testing.T) {
		if _, err := openStore("grpc", "", "http://127.0.0.1:9090", "tok"); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("unknown store returns error", func(t *testing.T) {
		if _, err := openStore("bogus", "", "", ""); err == nil {
			t.Fatal("expected error for unknown store")
		}
	})
}

func TestRunCLIValidationAndGrpcServer(t *testing.T) {
	t.Run("missing required flag returns exit 2", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{"--addr=127.0.0.1:0"}, &out, &errBuf)
		if code != 2 || !strings.Contains(errBuf.String(), "is required") {
			t.Fatalf("want exit 2 with required message, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("store grpc without grpc-endpoint returns exit 2", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{
			"--addr=127.0.0.1:0",
			"--allowed-origin=http://127.0.0.1:5173",
			"--store=grpc",
		}, &out, &errBuf)
		if code != 2 || !strings.Contains(errBuf.String(), "--store=grpc needs --grpc-endpoint") {
			t.Fatalf("want exit 2 for missing grpc-endpoint, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("non-loopback addr returns exit 1", func(t *testing.T) {
		var out, errBuf bytes.Buffer
		code := run(context.Background(), []string{
			"--addr=0.0.0.0:0",
			"--allowed-origin=http://127.0.0.1:5173",
			"--store=memory",
		}, &out, &errBuf)
		if code != 1 {
			t.Fatalf("want exit 1, got %d (%s)", code, errBuf.String())
		}
	})

	t.Run("run with store grpc starts and drains cleanly on cancel", func(t *testing.T) {
		owner, err := grpcstore.StartOwner(grpcstore.OwnerConfig{
			Addr:        "127.0.0.1:0",
			StateDir:    t.TempDir(),
			CallerToken: "test-bff-caller-token",
		})
		if err != nil {
			t.Fatalf("start owner: %v", err)
		}
		defer func() { _ = owner.Shutdown(context.Background()) }()

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		pr, pw := io.Pipe()
		var errBuf bytes.Buffer
		done := make(chan int, 1)
		go func() {
			defer func() { _ = pw.Close() }()
			done <- run(ctx, []string{
				"--addr=127.0.0.1:0",
				"--allowed-origin=http://127.0.0.1:5173",
				"--store=grpc",
				"--grpc-endpoint=" + owner.Endpoint(),
				"--grpc-token=" + owner.CallerToken(),
			}, pw, &errBuf)
		}()

		readyLine, readErr := bufio.NewReader(pr).ReadString('\n')
		cancel()
		_ = pr.Close()
		code := <-done
		if readErr != nil || !strings.Contains(readyLine, `"event":"ready"`) {
			t.Fatalf("want ready event line, got line=%q err=%v stderr=%s", readyLine, readErr, errBuf.String())
		}
		if code != 0 {
			t.Fatalf("want exit 0, got %d stderr=%s", code, errBuf.String())
		}
	})
}
