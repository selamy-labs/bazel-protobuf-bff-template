// Command fake-notes-grpc runs a stateful loopback Notes gRPC owner for testing (#63).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"example.com/bfftemplate/bff/testing/grpcstore"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("fake-notes-grpc", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", "", "loopback listen address, required")
	stateDir := fs.String("state-dir", "", "directory holding persisted notes and ledger, required")
	ledgerPath := fs.String("ledger-path", "", "optional override path for the JSONL request ledger")
	seedJSON := fs.String("seed-json", "", "optional JSON array of startup seeded notes")
	bffToken := fs.String("bff-token", os.Getenv("BFF_CALLER_TOKEN"), "expected BFF caller token (or BFF_CALLER_TOKEN), required")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *addr == "" || *stateDir == "" || strings.TrimSpace(*bffToken) == "" {
		fmt.Fprintln(stderr, "fake-notes-grpc: --addr, --state-dir, and --bff-token (or BFF_CALLER_TOKEN) are required")
		return 2
	}
	var seeds []grpcstore.SeedNote
	if *seedJSON != "" {
		if err := json.Unmarshal([]byte(*seedJSON), &seeds); err != nil {
			fmt.Fprintf(stderr, "fake-notes-grpc: invalid --seed-json: %v\n", err)
			return 2
		}
	}
	owner, err := grpcstore.StartOwner(grpcstore.OwnerConfig{
		Addr:        *addr,
		StateDir:    *stateDir,
		LedgerPath:  *ledgerPath,
		SeedNotes:   seeds,
		CallerToken: *bffToken,
	})
	if err != nil {
		fmt.Fprintf(stderr, "fake-notes-grpc: %v\n", err)
		return 1
	}
	ready, err := json.Marshal(map[string]string{
		"event":    "ready",
		"addr":     owner.Addr(),
		"endpoint": owner.Endpoint(),
		"profile":  "fake-notes-grpc",
	})
	if err != nil {
		return 1
	}
	fmt.Fprintln(stdout, string(ready))
	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := owner.Shutdown(shutdownCtx); err != nil {
		fmt.Fprintf(stderr, "fake-notes-grpc: shutdown: %v\n", err)
		return 1
	}
	return 0
}
