package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"example.com/bfftemplate/bff/server"
	testidentity "example.com/bfftemplate/bff/testing/identity"
	"example.com/bfftemplate/bff/testing/notesprivacy"
)

type seedNoteSpec struct {
	Owner      string `json:"owner"`
	ID         string `json:"id"`
	Title      string `json:"title"`
	Body       string `json:"body"`
	CreateTime string `json:"createTime,omitempty"`
}

type privacyBffOptions struct {
	addr           string
	allowedOrigin  string
	wireLogPath    string
	ownerMetaPath  string
	seedJSON       string
	mediaFramesDir string
	mediaGIFOut    string
	mediaDelayCS   int
}

func main() {
	opts := parseFlags()
	if opts.mediaFramesDir != "" {
		if err := runMediaTool(opts); err != nil {
			slog.Error("notes privacy media tool failed", "error", err)
			os.Exit(1)
		}
		return
	}
	if err := runPrivacyServer(opts); err != nil {
		slog.Error("notes privacy bff failed", "error", err)
		os.Exit(1)
	}
}

func parseFlags() privacyBffOptions {
	var opts privacyBffOptions
	flag.StringVar(&opts.addr, "addr", "127.0.0.1:0", "BFF listen address")
	flag.StringVar(&opts.allowedOrigin, "allowed-origin", "", "Allowed browser origin")
	flag.StringVar(&opts.wireLogPath, "wire-log", "", "Path to append owner gRPC wire JSONL events")
	flag.StringVar(&opts.ownerMetaPath, "owner-meta", "", "Path to write JSON owner endpoint metadata")
	flag.StringVar(&opts.seedJSON, "seed-json", "[]", "JSON array of seeded notes for FakeOwner")
	flag.StringVar(&opts.mediaFramesDir, "media-frames-dir", "", "Directory of extracted PNG frames to assemble as GIF")
	flag.StringVar(&opts.mediaGIFOut, "media-gif-out", "", "Output animated GIF path")
	flag.IntVar(&opts.mediaDelayCS, "media-delay-cs", 8, "Frame delay in centiseconds for assembled GIF")
	flag.Parse()
	return opts
}

func runMediaTool(opts privacyBffOptions) error {
	if opts.mediaGIFOut == "" {
		return fmt.Errorf("media-gif-out is required when media-frames-dir is set")
	}
	report, err := notesprivacy.RenderEvidenceGIF(opts.mediaFramesDir, opts.mediaGIFOut, opts.mediaDelayCS)
	if err != nil {
		return err
	}
	encoded, marshalErr := json.Marshal(report)
	if marshalErr != nil {
		return fmt.Errorf("marshal media report: %w", marshalErr)
	}
	_, writeErr := fmt.Fprintln(os.Stdout, string(encoded))
	return writeErr
}

func runPrivacyServer(opts privacyBffOptions) (err error) {
	seeds, parseErr := decodeSeeds(opts.seedJSON)
	if parseErr != nil {
		return parseErr
	}
	owner, ownerErr := notesprivacy.StartFakeOwner(notesprivacy.OwnerConfig{
		Initial:     seeds,
		WireLogPath: opts.wireLogPath,
	})
	if ownerErr != nil {
		return ownerErr
	}
	defer func() {
		if closeErr := owner.Close(); closeErr != nil && err == nil {
			err = closeErr
		}
	}()

	if opts.ownerMetaPath != "" {
		if metaErr := writeOwnerMeta(opts.ownerMetaPath, owner.URL(), opts.wireLogPath); metaErr != nil {
			return metaErr
		}
	}

	store, storeErr := notesprivacy.NewGRPCStore(owner.URL())
	if storeErr != nil {
		return storeErr
	}
	defer store.CloseIdleConnections()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	return server.Run(ctx, server.Config{
		Mode:          server.ModeDev,
		Addr:          opts.addr,
		AllowedOrigin: opts.allowedOrigin,
		Authenticator: testidentity.Authenticator{},
		Store:         store,
		Logger:        slog.New(slog.NewJSONHandler(os.Stderr, nil)),
		Stdout:        os.Stdout,
		Calls: server.CallLimits{
			DefaultDeadline: 5 * time.Second,
			MaxDeadline:     30 * time.Second,
			MaxRequestBytes: 64 << 10,
		},
		Listener: server.ListenerLimits{
			ReadHeaderTimeout: 5 * time.Second,
			ReadTimeout:       10 * time.Second,
			IdleTimeout:       30 * time.Second,
			MaxHeaderBytes:    16 << 10,
			ShutdownBound:     5 * time.Second,
		},
	})
}

func decodeSeeds(raw string) ([]notesprivacy.SeedNote, error) {
	if raw == "" {
		return nil, nil
	}
	var specs []seedNoteSpec
	if err := json.Unmarshal([]byte(raw), &specs); err != nil {
		return nil, fmt.Errorf("decode seed-json: %w", err)
	}
	seeds := make([]notesprivacy.SeedNote, 0, len(specs))
	for _, spec := range specs {
		var ts time.Time
		if spec.CreateTime != "" {
			parsed, parseErr := time.Parse(time.RFC3339Nano, spec.CreateTime)
			if parseErr != nil {
				return nil, fmt.Errorf("parse seed createTime %q: %w", spec.CreateTime, parseErr)
			}
			ts = parsed
		}
		seeds = append(seeds, notesprivacy.SeedNote{
			Owner:      spec.Owner,
			ID:         spec.ID,
			Title:      spec.Title,
			Body:       spec.Body,
			CreateTime: ts,
		})
	}
	return seeds, nil
}

func writeOwnerMeta(path string, ownerURL string, wireLogPath string) error {
	payload, marshalErr := json.Marshal(struct {
		OwnerURL    string `json:"ownerUrl"`
		WireLogPath string `json:"wireLogPath,omitempty"`
	}{
		OwnerURL:    ownerURL,
		WireLogPath: wireLogPath,
	})
	if marshalErr != nil {
		return fmt.Errorf("marshal owner meta: %w", marshalErr)
	}
	return os.WriteFile(path, append(payload, '\n'), 0o600)
}
