// Command bff-dev is the local development server. It accepts any test-identity subject and injects
// faults, so it is testonly, listens only on loopback, and says what it is when it starts.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"example.com/bfftemplate/bff/adapters/memory"
	"example.com/bfftemplate/bff/adapters/store/local"
	"example.com/bfftemplate/bff/ports"
	"example.com/bfftemplate/bff/server"
	"example.com/bfftemplate/bff/testing/faults"
	"example.com/bfftemplate/bff/testing/grpcstore"
	testidentity "example.com/bfftemplate/bff/testing/identity"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	// Nothing here has a default (spec 011 FR-016): the local demo's values are declared once in the typed
	// profile, and the launcher passes them; a bare run must say each one.
	fs := flag.NewFlagSet("bff-dev", flag.ContinueOnError)
	fs.SetOutput(stderr)
	addr := fs.String("addr", "", "loopback listen address, required")
	origin := fs.String("allowed-origin", "", "exact web origin, required")
	storeKind := fs.String("store", "", "memory, local with --data-dir, or grpc with --grpc-endpoint; required")
	dataDir := fs.String("data-dir", "", "the local store's directory")
	grpcEndpoint := fs.String("grpc-endpoint", "", "loopback fake gRPC owner URL for --store=grpc")
	grpcToken := fs.String("grpc-token", os.Getenv("BFF_GRPC_TOKEN"), "BFF caller token for --store=grpc")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	for _, item := range []struct {
		name, value string
	}{
		{"--addr", *addr},
		{"--allowed-origin", *origin},
		{"--store", *storeKind},
	} {
		if item.value == "" {
			fmt.Fprintf(stderr, "bff-dev: %s is required; the launcher passes it from tools/dev/profile.json\n", item.name)
			return 2
		}
	}
	store, err := openStore(*storeKind, *dataDir, *grpcEndpoint, *grpcToken)
	if err != nil {
		fmt.Fprintf(stderr, "bff-dev: %v\n", err)
		return 2
	}
	fmt.Fprintln(stderr, "bff-dev: TEST IDENTITY: any caller can claim any subject; never deploy this binary")
	err = server.Run(ctx, server.Config{
		Mode:          server.ModeDev,
		Addr:          *addr,
		AllowedOrigin: *origin,
		Authenticator: testidentity.Authenticator{},
		Store:         faults.Store{Next: store},
		Logger:        slog.New(slog.NewJSONHandler(stderr, nil)),
		Stdout:        stdout,
		// The local demo's bounds, declared once here (spec 011 FR-016); the server carries none.
		Calls:    server.CallLimits{DefaultDeadline: 2 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10},
		Listener: server.ListenerLimits{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10, ShutdownBound: 5 * time.Second},
	})
	if err != nil {
		fmt.Fprintf(stderr, "bff-dev: %v\n", err)
		return 1
	}
	return 0
}

// openStore is the one place the local demo's persistence is chosen (spec 012 FR-022).
func openStore(kind, dir, grpcEndpoint, grpcToken string) (ports.Store, error) {
	switch kind {
	case "memory":
		return memory.New(10000), nil // the local demo's bound, declared once here
	case "local":
		if dir == "" {
			return nil, fmt.Errorf("--store=local needs --data-dir")
		}
		return local.Open(dir)
	case "grpc":
		if grpcEndpoint == "" {
			return nil, fmt.Errorf("--store=grpc needs --grpc-endpoint")
		}
		if grpcToken == "" {
			return nil, fmt.Errorf("--store=grpc needs --grpc-token")
		}
		return grpcstore.Open(grpcEndpoint, grpcToken)
	default:
		return nil, fmt.Errorf("--store=%q is not memory, local, or grpc", kind)
	}
}
