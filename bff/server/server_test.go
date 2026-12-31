package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"example.com/bfftemplate/bff/adapters/memory"
	"example.com/bfftemplate/bff/identity"
	"example.com/bfftemplate/bff/ports"
	testidentity "example.com/bfftemplate/bff/testing/identity"
)

type verified struct{}

func (verified) Kind() identity.Kind { return identity.KindVerified }

func (verified) Authenticate(context.Context, string) (identity.Principal, error) {
	return identity.Principal{}, identity.ErrUnauthenticated
}

func valid() Config {
	return Config{
		Mode:          ModeProduction,
		Addr:          "127.0.0.1:0",
		AllowedOrigin: "https://app.example.com",
		Authenticator: verified{},
		Store:         memory.New(100),
		Logger:        slog.New(slog.DiscardHandler),
		Calls:         CallLimits{DefaultDeadline: 2 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10},
		Listener:      ListenerLimits{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10, ShutdownBound: 5 * time.Second},
	}
}

func TestCheck(t *testing.T) {
	dev := func(c *Config) { c.Mode, c.Authenticator = ModeDev, testidentity.Authenticator{} }
	cases := []struct {
		name   string
		change func(*Config)
		want   string
	}{
		{"production with a verifier", func(*Config) {}, ""},
		{"dev on loopback", dev, ""},
		{"dev on IPv6 loopback", func(c *Config) { dev(c); c.Addr = "[::1]:0" }, ""},
		{"production with test identity", func(c *Config) { c.Authenticator = testidentity.Authenticator{} }, "production mode refuses test-identity"},
		{"no authenticator", func(c *Config) { c.Authenticator = nil }, "no authenticator"},
		{"no store", func(c *Config) { c.Store = nil }, "no store"},
		{"dev with a verifier", func(c *Config) { c.Mode = ModeDev }, "dev mode expects test identity"},
		{"dev on every interface", func(c *Config) { dev(c); c.Addr = "0.0.0.0:0" }, "loopback"},
		{"dev on no host", func(c *Config) { dev(c); c.Addr = ":0" }, "loopback"},
		{"dev on a name", func(c *Config) { dev(c); c.Addr = "localhost:0" }, "loopback"},
		{"empty mode", func(c *Config) { c.Mode = "" }, "unknown mode"},
		{"wildcard origin", func(c *Config) { c.AllowedOrigin = "*" }, "exact"},
		{"empty origin", func(c *Config) { c.AllowedOrigin = "" }, "exact"},
		{"origin with a path", func(c *Config) { c.AllowedOrigin = "https://a.example/x" }, "exact"},
		// The bounds are required (omitted), checked (invalid), and no configuration bypasses an invariant.
		{"call limits omitted", func(c *Config) { c.Calls = CallLimits{} }, "calls.default_deadline: required"},
		{"max deadline omitted", func(c *Config) { c.Calls.MaxDeadline = 0 }, "calls.max_deadline: required"},
		{"default above the maximum", func(c *Config) { c.Calls.DefaultDeadline = 11 * time.Second }, "exceeds calls.max_deadline"},
		{"max deadline beyond the ceiling", func(c *Config) { c.Calls.MaxDeadline = 2 * time.Minute }, "calls.max_deadline: 2m0s exceeds the ceiling"},
		{"request bytes below the floor", func(c *Config) { c.Calls.MaxRequestBytes = 1024 }, "calls.max_request_bytes: 1024 is below"},
		{"request bytes beyond the ceiling", func(c *Config) { c.Calls.MaxRequestBytes = 2 << 20 }, "calls.max_request_bytes: 2097152 exceeds the ceiling"},
		{"listener omitted", func(c *Config) { c.Listener = ListenerLimits{} }, "listener.read_header_timeout: required"},
		{"read below read header", func(c *Config) { c.Listener.ReadTimeout = time.Second }, "listener.read_timeout: 1s is below"},
		{"idle omitted", func(c *Config) { c.Listener.IdleTimeout = 0 }, "listener.idle_timeout: required"},
		{"header bytes too small", func(c *Config) { c.Listener.MaxHeaderBytes = 100 }, "listener.max_header_bytes: 100 is outside"},
		{"shutdown omitted", func(c *Config) { c.Listener.ShutdownBound = 0 }, "listener.shutdown_bound: required"},
		{"shutdown beyond the ceiling", func(c *Config) { c.Listener.ShutdownBound = time.Minute }, "listener.shutdown_bound: 1m0s exceeds the ceiling"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			config := valid()
			c.change(&config)
			err := config.Check()
			switch {
			case c.want == "" && err != nil:
				t.Fatalf("want no error, got %v", err)
			case c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)):
				t.Fatalf("want %q, got %v", c.want, err)
			}
		})
	}
}

func TestRunRefusesBeforeListening(t *testing.T) {
	config := valid()
	config.Authenticator = testidentity.Authenticator{}
	var stdout bytes.Buffer
	config.Stdout = &stdout
	if err := Run(context.Background(), config); err == nil {
		t.Fatal("want a refusal")
	}
	if stdout.Len() != 0 {
		t.Fatalf("a refused server reported ready: %q", stdout.String())
	}
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestRunPrintsReadyAndStops(t *testing.T) {
	config := valid()
	stdout := &lockedBuffer{}
	config.Stdout = stdout
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, config) }()

	var event readyEvent
	deadline := time.Now().Add(5 * time.Second)
	for stdout.String() == "" {
		if time.Now().After(deadline) {
			t.Fatal("no ready event")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := json.Unmarshal([]byte(stdout.String()), &event); err != nil {
		t.Fatal(err)
	}
	if event.Event != "ready" || event.Mode != ModeProduction || event.Identity != "verified" {
		t.Fatalf("unexpected event %+v", event)
	}
	connection, err := net.Dial("tcp", event.Addr)
	if err != nil {
		t.Fatalf("not listening at the reported address: %v", err)
	}
	if err := connection.Close(); err != nil {
		t.Fatal(err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("shutdown: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("did not stop")
	}
}

type blockingStore struct {
	delegate      ports.Store
	entered       chan struct{}
	release       chan struct{}
	doneErr       chan error
	once          sync.Once
	rollbackDelay time.Duration
	rolledBack    atomic.Bool
}

func newBlockingStore() *blockingStore {
	return &blockingStore{
		delegate: memory.New(100),
		entered:  make(chan struct{}),
		release:  make(chan struct{}),
		doneErr:  make(chan error, 1),
	}
}

func (b *blockingStore) Put(ctx context.Context, note ports.Note) error {
	b.once.Do(func() { close(b.entered) })
	select {
	case <-b.release:
		err := b.delegate.Put(ctx, note)
		b.doneErr <- err
		return err
	case <-ctx.Done():
		if b.rollbackDelay > 0 {
			time.Sleep(b.rollbackDelay)
		}
		b.rolledBack.Store(true)
		b.doneErr <- ctx.Err()
		return ctx.Err()
	}
}

func (b *blockingStore) PutIfAbsent(ctx context.Context, note ports.Note) error {
	return b.delegate.PutIfAbsent(ctx, note)
}

func (b *blockingStore) Get(ctx context.Context, owner, id string) (ports.Note, error) {
	return b.delegate.Get(ctx, owner, id)
}

func startTestServer(t *testing.T, config Config) (string, context.CancelFunc, <-chan error) {
	t.Helper()
	stdout := &lockedBuffer{}
	config.Stdout = stdout
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, config) }()
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(stdout.String(), "\n") {
		if time.Now().After(deadline) {
			cancel()
			t.Fatal("no ready event")
		}
		time.Sleep(5 * time.Millisecond)
	}
	var event readyEvent
	if err := json.Unmarshal([]byte(stdout.String()), &event); err != nil {
		cancel()
		t.Fatal(err)
	}
	return event.Addr, cancel, done
}

func postCreateNote(addr string) (*http.Response, error) {
	req, err := http.NewRequest(
		http.MethodPost,
		"http://"+addr+"/template.notes.v1.NoteService/CreateNote",
		strings.NewReader(`{"note":{"title":"drained","body":"ok"}}`),
	)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	req.Header.Set("Authorization", "Bearer test-identity.ana")
	return (&http.Client{Timeout: 5 * time.Second}).Do(req)
}

func TestRunDrainsAdmittedWriteToCompletion(t *testing.T) {
	// Arrange
	store := newBlockingStore()
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Calls = CallLimits{DefaultDeadline: 5 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10}
	config.Listener.ShutdownBound = 2 * time.Second
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	type callResult struct {
		resp *http.Response
		err  error
	}
	callCh := make(chan callResult, 1)
	go func() {
		resp, err := postCreateNote(addr)
		callCh <- callResult{resp, err}
	}()
	<-store.entered

	// Act: begin draining while the admitted write is in flight, then release it cleanly.
	cancel()
	time.Sleep(20 * time.Millisecond)
	close(store.release)
	callRes := <-callCh
	runErr := <-done

	// Assert
	if callRes.err != nil {
		t.Fatalf("CreateNote failed during drain: %v", callRes.err)
	}
	defer func() { _ = callRes.resp.Body.Close() }()
	if callRes.resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", callRes.resp.StatusCode)
	}
	if runErr != nil {
		t.Fatalf("Run shutdown error = %v, want nil", runErr)
	}
	if putErr := <-store.doneErr; putErr != nil {
		t.Fatalf("store Put error = %v, want nil", putErr)
	}
}

func TestRunCancelsAdmittedWriteWhenDrainExpires(t *testing.T) {
	// Arrange
	store := newBlockingStore()
	store.rollbackDelay = 30 * time.Millisecond
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Calls = CallLimits{DefaultDeadline: 5 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10}
	config.Listener.ShutdownBound = 100 * time.Millisecond
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	type callResult struct {
		resp *http.Response
		err  error
	}
	callCh := make(chan callResult, 1)
	go func() {
		resp, err := postCreateNote(addr)
		callCh <- callResult{resp, err}
	}()
	<-store.entered

	// Act: trigger shutdown without releasing the store so ShutdownBound expires first.
	start := time.Now()
	cancel()
	runErr := <-done
	rolledBackAtReturn := store.rolledBack.Load()
	elapsed := time.Since(start)
	callRes := <-callCh
	if callRes.resp != nil {
		defer func() { _ = callRes.resp.Body.Close() }()
	}

	// Assert
	if !errors.Is(runErr, context.DeadlineExceeded) {
		t.Fatalf("Run error = %v, want context.DeadlineExceeded", runErr)
	}
	if !rolledBackAtReturn {
		t.Fatal("Run returned before canceled write finished rollback")
	}
	if putErr := <-store.doneErr; !errors.Is(putErr, context.Canceled) {
		t.Fatalf("in-flight Put ctx error = %v, want context.Canceled", putErr)
	}
	if callRes.err != nil || callRes.resp.StatusCode == http.StatusOK {
		t.Fatalf("expected clean canceled HTTP error before close, got resp=%v err=%v", callRes.resp, callRes.err)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("drain blocked for %v, expected cancellation near ShutdownBound", elapsed)
	}
}

type unresponsiveStore struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (u *unresponsiveStore) Put(context.Context, ports.Note) error {
	u.once.Do(func() { close(u.entered) })
	<-u.release
	return ports.ErrUnavailable
}

func (u *unresponsiveStore) PutIfAbsent(ctx context.Context, note ports.Note) error {
	return u.Put(ctx, note)
}

func (u *unresponsiveStore) Get(context.Context, string, string) (ports.Note, error) {
	return ports.Note{}, ports.ErrNotFound
}

func TestRunBoundsWaitWhenWriteIgnoresCancel(t *testing.T) {
	// Arrange
	store := &unresponsiveStore{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	t.Cleanup(func() { close(store.release) })
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Calls = CallLimits{DefaultDeadline: 5 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10}
	config.Listener.ShutdownBound = 60 * time.Millisecond
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	callDone := make(chan error, 1)
	go func() {
		resp, err := postCreateNote(addr)
		if resp != nil {
			_ = resp.Body.Close()
		}
		callDone <- err
	}()
	<-store.entered

	// Act
	start := time.Now()
	cancel()
	runErr := <-done
	elapsed := time.Since(start)
	<-callDone

	// Assert
	if !errors.Is(runErr, context.DeadlineExceeded) {
		t.Fatalf("Run error = %v, want context.DeadlineExceeded", runErr)
	}
	if elapsed >= 2*time.Second {
		t.Fatalf("unresponsive write blocked shutdown for %v", elapsed)
	}
}

func TestRunJoinsUnacknowledgedHandlersErrorWhenWriteIgnoresCancel(t *testing.T) {
	// Arrange
	store := &unresponsiveStore{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	t.Cleanup(func() { close(store.release) })
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Calls = CallLimits{DefaultDeadline: 5 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10}
	config.Listener.ShutdownBound = 60 * time.Millisecond
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	callDone := make(chan struct{})
	go func() {
		resp, err := postCreateNote(addr)
		if err == nil && resp != nil {
			_ = resp.Body.Close()
		}
		close(callDone)
	}()
	<-store.entered

	// Act
	cancel()
	runErr := <-done
	<-callDone

	// Assert
	if !errors.Is(runErr, ErrUnacknowledgedHandlers) {
		t.Fatalf("Run error = %v, want ErrUnacknowledgedHandlers", runErr)
	}
}

func TestRunOmitsUnacknowledgedHandlersErrorWhenWriteExitsDuringGrace(t *testing.T) {
	// Arrange
	store := newBlockingStore()
	store.rollbackDelay = 20 * time.Millisecond
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Calls = CallLimits{DefaultDeadline: 5 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10}
	config.Listener.ShutdownBound = 100 * time.Millisecond
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	callDone := make(chan struct{})
	go func() {
		resp, err := postCreateNote(addr)
		if err == nil && resp != nil {
			_ = resp.Body.Close()
		}
		close(callDone)
	}()
	<-store.entered

	// Act
	cancel()
	runErr := <-done
	<-callDone

	// Assert
	if errors.Is(runErr, ErrUnacknowledgedHandlers) {
		t.Fatalf("Run error = %v, want no ErrUnacknowledgedHandlers after cooperative exit", runErr)
	}
}

func TestRunTimeoutOnSlowHeadersNeverAdmitsLateWrite(t *testing.T) {
	// Arrange
	store := newBlockingStore()
	accepted := make(chan struct{})
	var acceptOnce sync.Once
	config := valid()
	config.Mode = ModeDev
	config.Authenticator = testidentity.Authenticator{}
	config.Store = store
	config.Listener.ReadHeaderTimeout = 5 * time.Second
	config.Listener.ShutdownBound = 80 * time.Millisecond
	config.connState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			acceptOnce.Do(func() { close(accepted) })
		}
	}
	addr, cancel, done := startTestServer(t, config)
	t.Cleanup(cancel)

	conn, err := net.DialTimeout("tcp", addr, 2*time.Second)
	if err != nil {
		t.Fatalf("dial slow connection: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if _, err := conn.Write([]byte("POST /template.notes.v1.NoteService/CreateNote HTTP/1.1\r\nHost: 127.0.0.1\r\n")); err != nil {
		t.Fatalf("write partial headers: %v", err)
	}
	select {
	case <-accepted:
	case <-time.After(2 * time.Second):
		t.Fatal("server never accepted connection")
	}

	// Act: expire drain while headers are still incomplete and verify the server closes the socket immediately.
	cancel()
	runErr := <-done
	_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	var buf [1]byte
	n, readErr := conn.Read(buf[:])

	// Assert
	if !errors.Is(runErr, context.DeadlineExceeded) {
		t.Fatalf("Run error = %v, want context.DeadlineExceeded", runErr)
	}
	var netErr net.Error
	if readErr == nil || n != 0 || (errors.As(readErr, &netErr) && netErr.Timeout()) {
		t.Fatalf("expected closed socket after drain expiry, got n=%d err=%v", n, readErr)
	}
	select {
	case <-store.entered:
		t.Fatal("late slow-header request entered store after drain expiry")
	default:
	}
}
