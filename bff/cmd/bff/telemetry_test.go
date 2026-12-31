package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"example.com/bfftemplate/bff/adapters/identity/oidc"
	"example.com/bfftemplate/bff/identity"
	"example.com/bfftemplate/bff/ports"
)

func TestTelemetryCompositionDefaultsAndProvenance(t *testing.T) {
	env := map[string]string{"BFF_OTEL_ENDPOINT": "http://127.0.0.1:4318", "BFF_RELEASE_REVISION": strings.Repeat("a", 40)}
	c, sources, err := resolveTelemetry(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if c.QueueSize != 2048 || c.BatchSize != 512 || *c.SampleRatio != 1 || sources["BFF_OTEL_ENDPOINT"] != "environment" || sources["BFF_OTEL_QUEUE_SIZE"] != "composition" {
		t.Fatalf("config=%+v sources=%v", c, sources)
	}
	env["BFF_OTEL_QUEUE_SIZE"] = "8"
	env["BFF_OTEL_BATCH_SIZE"] = "2"
	env["BFF_OTEL_EXPORT_TIMEOUT"] = "200ms"
	env["BFF_OTEL_SAMPLE_RATIO"] = "0"
	c, sources, err = resolveTelemetry(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	if c.QueueSize != 8 || c.BatchSize != 2 || c.ExportTimeout != 200*time.Millisecond || *c.SampleRatio != 0 || sources["BFF_OTEL_EXPORT_TIMEOUT"] != "environment" {
		t.Fatalf("config=%+v sources=%v", c, sources)
	}
}
func TestTelemetryCompositionRefusesMissingAndInvalid(t *testing.T) {
	for _, tc := range []struct{ key, value string }{{"BFF_OTEL_ENDPOINT", ""}, {"BFF_RELEASE_REVISION", ""}, {"BFF_OTEL_SAMPLE_RATIO", "NaN"}, {"BFF_OTEL_QUEUE_SIZE", "many"}, {"BFF_OTEL_BATCH_DELAY", "forever"}, {"BFF_OTEL_BUCKETS", ".1,.1"}} {
		env := map[string]string{"BFF_OTEL_ENDPOINT": "http://127.0.0.1:4318", "BFF_RELEASE_REVISION": strings.Repeat("a", 40)}
		env[tc.key] = tc.value
		if _, _, err := resolveTelemetry(func(k string) string { return env[k] }); err == nil {
			t.Errorf("accepted %s=%q", tc.key, tc.value)
		}
	}
}

func TestTelemetryProjectIDResolution(t *testing.T) {
	baseEnv := func() map[string]string {
		return map[string]string{
			"BFF_OTEL_ENDPOINT":    "http://127.0.0.1:4318",
			"BFF_RELEASE_REVISION": strings.Repeat("a", 40),
		}
	}

	t.Run("valid GCP project ID is wired", func(t *testing.T) {
		env := baseEnv()
		env["GOOGLE_CLOUD_PROJECT"] = "example-gcp-project"
		c, sources, err := resolveTelemetry(func(k string) string { return env[k] })
		if err != nil {
			t.Fatal(err)
		}
		if c.ProjectID != "example-gcp-project" {
			t.Errorf("ProjectID = %q, want %q", c.ProjectID, "example-gcp-project")
		}
		if sources["GOOGLE_CLOUD_PROJECT"] != "environment" {
			t.Errorf("sources[GOOGLE_CLOUD_PROJECT] = %q, want environment", sources["GOOGLE_CLOUD_PROJECT"])
		}
	})

	t.Run("valid GCP project ID with surrounding whitespace is trimmed", func(t *testing.T) {
		env := baseEnv()
		env["GOOGLE_CLOUD_PROJECT"] = "  my-prod-project-123  "
		c, sources, err := resolveTelemetry(func(k string) string { return env[k] })
		if err != nil {
			t.Fatal(err)
		}
		if c.ProjectID != "my-prod-project-123" {
			t.Errorf("ProjectID = %q, want %q", c.ProjectID, "my-prod-project-123")
		}
		if sources["GOOGLE_CLOUD_PROJECT"] != "environment" {
			t.Errorf("sources[GOOGLE_CLOUD_PROJECT] = %q, want environment", sources["GOOGLE_CLOUD_PROJECT"])
		}
	})

	t.Run("invalid GCP project ID leaves ProjectID empty for bare trace ID emission", func(t *testing.T) {
		for _, invalid := range []string{
			"INVALID_UPPERCASE",
			"123-leading-digit",
			"-leading-dash",
			"trailing-dash-",
			"shrt",
			strings.Repeat("a", 31),
			"invalid_char$",
		} {
			env := baseEnv()
			env["GOOGLE_CLOUD_PROJECT"] = invalid
			c, sources, err := resolveTelemetry(func(k string) string { return env[k] })
			if err != nil {
				t.Fatalf("unexpected error for %q: %v", invalid, err)
			}
			if c.ProjectID != "" {
				t.Errorf("expected empty ProjectID for invalid %q, got %q", invalid, c.ProjectID)
			}
			if sources["GOOGLE_CLOUD_PROJECT"] != "environment (ignored: invalid)" {
				t.Errorf("expected 'environment (ignored: invalid)' source for invalid %q, got %q", invalid, sources["GOOGLE_CLOUD_PROJECT"])
			}
		}
	})

	t.Run("absent GOOGLE_CLOUD_PROJECT leaves ProjectID empty", func(t *testing.T) {
		env := baseEnv()
		c, sources, err := resolveTelemetry(func(k string) string { return env[k] })
		if err != nil {
			t.Fatal(err)
		}
		if c.ProjectID != "" {
			t.Errorf("expected empty ProjectID, got %q", c.ProjectID)
		}
		if sources["GOOGLE_CLOUD_PROJECT"] != "composition" {
			t.Errorf("expected composition source, got %q", sources["GOOGLE_CLOUD_PROJECT"])
		}
	})
}

func TestTelemetryCompositionDefaultShutdownTimeoutIsThreeSeconds(t *testing.T) {
	// Arrange
	env := map[string]string{
		"BFF_OTEL_ENDPOINT":    "http://127.0.0.1:4318",
		"BFF_RELEASE_REVISION": strings.Repeat("a", 40),
	}

	// Act
	c, _, err := resolveTelemetry(func(k string) string { return env[k] })
	if err != nil {
		t.Fatalf("resolveTelemetry: %v", err)
	}

	// Assert
	if c.ShutdownTimeout != 3*time.Second {
		t.Fatalf("ShutdownTimeout = %v, want 3s", c.ShutdownTimeout)
	}
}

type acceptAllVerifier struct{}

func (acceptAllVerifier) Verify(context.Context, string) (string, error) { return "ana", nil }

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type shutdownProbeStore struct {
	unresponsiveEntered chan struct{}
	cooperativeEntered  chan struct{}
	release             chan struct{}
	unresponsiveOnce    sync.Once
	cooperativeOnce     sync.Once
}

func (s *shutdownProbeStore) Put(ctx context.Context, note ports.Note) error {
	if note.Title == "cooperative-span" {
		s.cooperativeOnce.Do(func() { close(s.cooperativeEntered) })
		<-ctx.Done()
		return ctx.Err()
	}
	s.unresponsiveOnce.Do(func() { close(s.unresponsiveEntered) })
	<-s.release
	return ports.ErrUnavailable
}

func (s *shutdownProbeStore) PutIfAbsent(ctx context.Context, note ports.Note) error {
	return s.Put(ctx, note)
}

func (s *shutdownProbeStore) Get(context.Context, string, string) (ports.Note, error) {
	return ports.Note{}, ports.ErrNotFound
}

func TestRunInstrumentedStopsWithinCloudRunWindowWithSlowHandler(t *testing.T) {
	// Arrange
	stopCollector := make(chan struct{})
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-stopCollector:
		}
	}))
	t.Cleanup(func() {
		close(stopCollector)
		collector.Close()
	})

	parsed, err := parse([]string{
		"--addr=127.0.0.1:0",
		"--allowed-origin=https://app.example.com",
		"--verifier-issuer=https://issuer.example/",
		"--verifier-audience=bff",
		"--verifier-jwks-url=https://issuer.example/jwks",
	}, noEnvironment)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	cfg, err := configure(parsed, func(oidc.Settings) (identity.Verifier, error) {
		return acceptAllVerifier{}, nil
	})
	if err != nil {
		t.Fatalf("configure: %v", err)
	}
	telemetryCfg, _, err := resolveTelemetry(func(k string) string {
		return map[string]string{
			"BFF_OTEL_ENDPOINT":    collector.URL,
			"BFF_RELEASE_REVISION": strings.Repeat("a", 40),
		}[k]
	})
	if err != nil {
		t.Fatalf("resolveTelemetry: %v", err)
	}

	store := &shutdownProbeStore{
		unresponsiveEntered: make(chan struct{}),
		cooperativeEntered:  make(chan struct{}),
		release:             make(chan struct{}),
	}
	t.Cleanup(func() { close(store.release) })
	cfg.Store = store
	stdout := &syncBuffer{}
	cfg.Stdout = stdout

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	done := make(chan error, 1)
	go func() { done <- runInstrumented(ctx, cfg, telemetryCfg, slog.DiscardHandler) }()

	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(stdout.String(), "\n") {
		if time.Now().After(deadline) {
			t.Fatal("server never printed ready event")
		}
		time.Sleep(5 * time.Millisecond)
	}
	var ready struct {
		Addr string `json:"addr"`
	}
	if err := json.Unmarshal([]byte(stdout.String()), &ready); err != nil {
		t.Fatalf("unmarshal ready event: %v", err)
	}

	sendCreate := func(title string) {
		req, reqErr := http.NewRequest(
			http.MethodPost,
			"http://"+ready.Addr+"/template.notes.v1.NoteService/CreateNote",
			strings.NewReader(`{"note":{"title":"`+title+`","body":"slow"}}`),
		)
		if reqErr != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Connect-Protocol-Version", "1")
		req.Header.Set("Connect-Timeout-Ms", "10000")
		req.Header.Set("Authorization", "Bearer synthetic-token")
		resp, doErr := (&http.Client{Timeout: 12 * time.Second}).Do(req)
		if doErr == nil && resp != nil {
			_ = resp.Body.Close()
		}
	}
	go sendCreate("slow-unresponsive")
	go sendCreate("cooperative-span")
	<-store.unresponsiveEntered
	<-store.cooperativeEntered

	// Act
	start := time.Now()
	cancel()
	runErr := <-done
	elapsed := time.Since(start)
	t.Logf("whole stop elapsed=%v err=%v", elapsed, runErr)

	// Assert: HTTP drain + post-cancel handler grace + telemetry flush finish inside Cloud Run's 10s window with margin.
	const maxAllowedStop = 9 * time.Second
	if elapsed >= maxAllowedStop {
		t.Fatalf("whole stop took %v (err=%v), want < %v inside Cloud Run's 10s stop window", elapsed, runErr, maxAllowedStop)
	}
}
