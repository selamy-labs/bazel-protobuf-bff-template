package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"example.com/bfftemplate/bff/adapters/identity/oidc"
	"example.com/bfftemplate/bff/adapters/memory"
	"example.com/bfftemplate/bff/adapters/store/object"
	"example.com/bfftemplate/bff/identity"
	"example.com/bfftemplate/bff/ports"
	"example.com/bfftemplate/bff/server"
)

type options struct {
	webRoot         string
	signInClientID  string
	addr            string
	allowedOrigin   string
	mode            string
	identity        string
	defaultDeadline time.Duration
	maxDeadline     time.Duration
	maxRequestBytes int
	shutdownBound   time.Duration
	maxNotes        int
	verifier        oidc.Settings
	store           string
	bucket          string
}

// The composition's defaults (spec 011 FR-016): each is set here once, read by its flag, then its BFF_*
// variable, then this value; nothing below this package carries a default of its own.
const (
	defaultDeadline = 2 * time.Second
	maxDeadline     = 10 * time.Second
	maxRequestBytes = 64 << 10
	shutdownBound   = 5 * time.Second
	maxNotes        = 10000
	// The managed store's endpoints (spec 012 FR-017): the public bucket API, and the metadata server's token
	// endpoint where a hosted runtime reads a token for its own identity. Declared once here, required below.
	objectEndpoint         = "https://storage.googleapis.com"
	objectTokenURL         = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token"
	objectPrefix           = "notes"
	objectHTTPTimeout      = 10 * time.Second
	objectTokenMaxBytes    = 64 << 10
	objectMaxBytes         = 1 << 20
	objectTokenRefreshSkew = time.Minute
	// maxNotesCeiling is an invariant: the memory store is the example's, never a production database.
	maxNotesCeiling = 1_000_000
)

// The listener's bounds, set once here and not read from outside: the server requires them.
var listener = server.ListenerLimits{
	ReadHeaderTimeout: 5 * time.Second,
	ReadTimeout:       15 * time.Second,
	IdleTimeout:       60 * time.Second,
	MaxHeaderBytes:    16 << 10,
}

// parse reads flags, which default to the BFF_* environment. A variable that does not parse is refused by name.
func parse(args []string, getenv func(string) string) (options, error) {
	var parsed options
	parsed.verifier.Policy = verifierPolicy()
	flags := flag.NewFlagSet("bff", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&parsed.addr, "addr", fallback(getenv("BFF_ADDR"), defaultAddr(getenv("PORT"))), "listen address")
	flags.StringVar(&parsed.allowedOrigin, "allowed-origin", getenv("BFF_ALLOWED_ORIGIN"), "exact web origin")
	flags.StringVar(&parsed.webRoot, "web-root", fallback(getenv("BFF_WEB_ROOT"), "/web"), "built production browser assets")
	flags.StringVar(&parsed.signInClientID, "signin-client-id", getenv("BFF_SIGNIN_CLIENT_ID"), "public browser OIDC client ID; unset omits browser sign-in configuration")
	flags.StringVar(&parsed.mode, "mode", fallback(getenv("BFF_MODE"), string(server.ModeProduction)), "only production")
	flags.StringVar(&parsed.identity, "identity", fallback(getenv("BFF_IDENTITY"), "verifier"), "only verifier")
	// The issuer whose tokens are accepted (spec 012 FR-015): no default, each required when the identity is the
	// verifier; the hosted inputs' names, which the service module passes as the same variables.
	flags.StringVar(&parsed.verifier.Issuer, "verifier-issuer", getenv("BFF_VERIFIER_ISSUER"), "the exact iss claim accepted")
	flags.StringVar(&parsed.verifier.Audience, "verifier-audience", getenv("BFF_VERIFIER_AUDIENCE"), "the aud claim accepted")
	flags.StringVar(&parsed.verifier.JWKSURL, "verifier-jwks-url", getenv("BFF_VERIFIER_JWKS_URL"), "where the issuer publishes its signing keys")
	durations := []struct {
		target *time.Duration
		flag   string
		env    string
		value  time.Duration
		usage  string
	}{
		{&parsed.defaultDeadline, "default-deadline", "BFF_DEFAULT_DEADLINE", defaultDeadline, "deadline for a call that sets none"},
		{&parsed.maxDeadline, "max-deadline", "BFF_MAX_DEADLINE", maxDeadline, "cap on any client deadline"},
		{&parsed.shutdownBound, "shutdown-bound", "BFF_SHUTDOWN_BOUND", shutdownBound, "how long a stop drains"},
	}
	for _, d := range durations {
		value, err := envDuration(getenv, d.env, d.value)
		if err != nil {
			return options{}, err
		}
		flags.DurationVar(d.target, d.flag, value, d.usage)
	}
	bytes, err := envInt(getenv, "BFF_MAX_REQUEST_BYTES", maxRequestBytes)
	if err != nil {
		return options{}, err
	}
	flags.IntVar(&parsed.maxRequestBytes, "max-request-bytes", bytes, "largest request body, enforced before decoding")
	notes, err := envInt(getenv, "BFF_MAX_NOTES", maxNotes)
	if err != nil {
		return options{}, err
	}
	flags.IntVar(&parsed.maxNotes, "max-notes", notes, "how many notes the memory store holds")
	// The store (spec 012 FR-017): memory, the example's, or object, a managed bucket the contract names.
	flags.StringVar(&parsed.store, "store", fallback(getenv("BFF_STORE"), "memory"), "memory or object")
	flags.StringVar(&parsed.bucket, "object-bucket", getenv("BFF_OBJECT_BUCKET"), "the bucket, required with --store=object")
	if err := flags.Parse(args); err != nil {
		return options{}, err
	}
	return parsed, nil
}

// defaultAddr is the listen address when neither the flag nor BFF_ADDR says: every interface on PORT, which a
// hosted container runtime sets (spec 012 FR-018), or 8080 without it. The precedence is the flag, then
// BFF_ADDR, then PORT, then 8080; the ready event prints the address actually bound.
func defaultAddr(port string) string {
	if port == "" {
		return ":8080"
	}
	return "0.0.0.0:" + port
}

func fallback(value, otherwise string) string {
	if value != "" {
		return value
	}
	return otherwise
}

func envDuration(getenv func(string) string, name string, otherwise time.Duration) (time.Duration, error) {
	raw := getenv(name)
	if raw == "" {
		return otherwise, nil
	}
	value, err := time.ParseDuration(raw)
	if err != nil {
		return 0, fmt.Errorf("%s: %q is not a duration such as 2s or 500ms", name, raw)
	}
	return value, nil
}

func envInt(getenv func(string) string, name string, otherwise int) (int, error) {
	raw := getenv(name)
	if raw == "" {
		return otherwise, nil
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("%s: %q is not a whole number", name, raw)
	}
	return value, nil
}

// configure refuses anything but production with a verifier. This binary links no test identity,
// so asking for it is a mistake to report, not a mode to honor. The bounds go down as required
// parameters; the server's check refuses a bound outside its invariants, whatever asked for it.
// Without an issuer named, no verifier is configured and the server refuses to start: this repository
// ships no identity provider, only the adapter for one.
func configure(parsed options, newVerifier func(oidc.Settings) (identity.Verifier, error)) (server.Config, error) {
	if parsed.mode != string(server.ModeProduction) {
		return server.Config{}, fmt.Errorf("this binary runs only in production mode, not %q", parsed.mode)
	}
	if parsed.identity != "verifier" {
		return server.Config{}, fmt.Errorf("production mode refuses identity %q", parsed.identity)
	}
	if missingIssuer(parsed.verifier) {
		return server.Config{}, errors.New("no verifier is configured: name the issuer with --verifier-issuer, --verifier-audience and --verifier-jwks-url (or BFF_VERIFIER_ISSUER, BFF_VERIFIER_AUDIENCE, BFF_VERIFIER_JWKS_URL); this repository ships no identity provider")
	}
	if newVerifier == nil {
		return server.Config{}, errors.New("no verifier is configured; assign newVerifier in bff/cmd/bff/verifier.go")
	}
	verifier, err := newVerifier(parsed.verifier)
	if err != nil {
		return server.Config{}, fmt.Errorf("verifier: %w", err)
	}
	authenticator, err := identity.NewBearer(verifier)
	if err != nil {
		return server.Config{}, err
	}
	if parsed.maxNotes < 1 || parsed.maxNotes > maxNotesCeiling {
		return server.Config{}, fmt.Errorf("max-notes: %d is outside 1 to %d; the ceiling is an invariant, not a setting", parsed.maxNotes, maxNotesCeiling)
	}
	store, err := openStore(parsed)
	if err != nil {
		return server.Config{}, err
	}
	limits := listener
	limits.ShutdownBound = parsed.shutdownBound
	var signIn *browserSignIn
	if parsed.signInClientID != "" {
		signIn = &browserSignIn{Issuer: parsed.verifier.Issuer, ClientID: parsed.signInClientID}
	}
	cfg := server.Config{
		Web:           webHandler(parsed.webRoot, signIn),
		Mode:          server.ModeProduction,
		Addr:          parsed.addr,
		AllowedOrigin: parsed.allowedOrigin,
		Authenticator: authenticator,
		Store:         store,
		Calls: server.CallLimits{
			DefaultDeadline: parsed.defaultDeadline,
			MaxDeadline:     parsed.maxDeadline,
			MaxRequestBytes: parsed.maxRequestBytes,
		},
		Listener: limits,
	}
	if signIn != nil {
		cfg.SignIn = newOIDCRelay(signIn.Issuer, signIn.ClientID, parsed.allowedOrigin)
	}
	return cfg, nil
}

// openStore is the one place the production persistence is chosen (spec 012 FR-017): the memory store with its
// bound, or one object per note in the bucket the contract names, through the endpoints declared above.
func openStore(parsed options) (ports.Store, error) {
	switch parsed.store {
	case "memory":
		return memory.New(parsed.maxNotes), nil
	case "object":
		if parsed.bucket == "" {
			return nil, errors.New("object-bucket: required with --store=object (or BFF_OBJECT_BUCKET)")
		}
		return object.Open(object.Settings{Bucket: parsed.bucket, Endpoint: objectEndpoint, TokenURL: objectTokenURL, Prefix: objectPrefix, TokenMaxBytes: objectTokenMaxBytes, ObjectMaxBytes: objectMaxBytes, TokenRefreshSkew: objectTokenRefreshSkew}, &http.Client{Timeout: objectHTTPTimeout})
	default:
		return nil, fmt.Errorf("store: %q is neither memory nor object", parsed.store)
	}
}

func missingIssuer(s oidc.Settings) bool {
	return s.Issuer == "" && s.Audience == "" && s.JWKSURL == ""
}
