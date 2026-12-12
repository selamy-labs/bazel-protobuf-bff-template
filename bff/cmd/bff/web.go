package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"time"
)

const browserContentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

type browserSignIn struct {
	Issuer   string `json:"issuer"`
	ClientID string `json:"clientId"`
}

type browserConfiguration struct {
	BFFURL string         `json:"bffUrl"`
	SignIn *browserSignIn `json:"signIn,omitempty"`
}

type oidcRelay struct {
	issuer, clientID, allowedOrigin string
	client                          *http.Client
}

func newOIDCRelay(issuer, clientID, allowedOrigin string) *oidcRelay {
	return &oidcRelay{issuer: issuer, clientID: clientID, allowedOrigin: allowedOrigin, client: &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

func parseExactOrigin(raw string) (*url.URL, bool) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" || parsed.User != nil || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, false
	}
	return parsed, parsed.Scheme == "http" || parsed.Scheme == "https"
}

func validRedirectURI(redirectURI, allowedOrigin string) bool {
	origin, ok := parseExactOrigin(allowedOrigin)
	target, err := url.Parse(redirectURI)
	if !ok || err != nil || target.User != nil || target.RawQuery != "" || target.Fragment != "" {
		return false
	}
	return target.Scheme == origin.Scheme && target.Host == origin.Host && strings.HasPrefix(target.Path, "/")
}

func validOIDCEndpoint(raw any) (string, bool) {
	text, ok := raw.(string)
	parsed, err := url.Parse(text)
	if !ok || text == "" || err != nil || parsed.Host == "" {
		return "", false
	}
	ip := net.ParseIP(parsed.Hostname())
	return text, parsed.Scheme == "https" || (parsed.Scheme == "http" && ip != nil && ip.IsLoopback())
}

func doOIDCJSON(client *http.Client, req *http.Request, dst any) error {
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, (64<<10)+1))
	if resp.StatusCode != http.StatusOK || err != nil || len(raw) > 64<<10 {
		return errors.New("oidc upstream rejected")
	}
	return json.Unmarshal(raw, dst)
}

func fetchOIDCDiscovery(ctx context.Context, client *http.Client, issuer string) (string, string, error) {
	base, ok := validOIDCEndpoint(issuer)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(base, "/")+"/.well-known/openid-configuration", nil)
	var doc map[string]any
	if !ok || err != nil || doOIDCJSON(client, req, &doc) != nil || doc["issuer"] != issuer {
		return "", "", errors.New("invalid discovery document")
	}
	authURL, okAuth := validOIDCEndpoint(doc["authorization_endpoint"])
	tokenURL, okTok := validOIDCEndpoint(doc["token_endpoint"])
	if !okAuth || !okTok {
		return "", "", errors.New("invalid discovery endpoints")
	}
	return authURL, tokenURL, nil
}

func (r *oidcRelay) Discover(ctx context.Context) (string, string, error) {
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	authURL, _, err := fetchOIDCDiscovery(callCtx, r.client, r.issuer)
	return r.issuer, authURL, err
}

func (r *oidcRelay) Exchange(ctx context.Context, code, redirectURI, clientID, codeVerifier string) (string, error) {
	if r.clientID == "" || clientID != r.clientID ||
		strings.TrimSpace(code) == "" || strings.TrimSpace(codeVerifier) == "" ||
		!validRedirectURI(redirectURI, r.allowedOrigin) {
		return "", errors.New("token exchange rejected")
	}
	callCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, tokenURL, err := fetchOIDCDiscovery(callCtx, r.client, r.issuer)
	if err != nil {
		return "", errors.New("token exchange rejected")
	}
	form := url.Values{"grant_type": {"authorization_code"}, "code": {code}, "redirect_uri": {redirectURI}, "client_id": {clientID}, "code_verifier": {codeVerifier}}
	req, reqErr := http.NewRequestWithContext(callCtx, http.MethodPost, tokenURL, strings.NewReader(form.Encode()))
	if reqErr != nil {
		return "", errors.New("token exchange rejected")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var payload struct {
		IDToken string `json:"id_token"`
	}
	if err := doOIDCJSON(r.client, req, &payload); err != nil || payload.IDToken == "" {
		return "", errors.New("token exchange rejected")
	}
	return payload.IDToken, nil
}

// webHandler serves the packaged browser on the RPC origin. The empty base URL is relative to
// that origin. Only public sign-in metadata is exposed; credentials and signing keys stay outside.
func webHandler(root string, signIn *browserSignIn) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", browserContentSecurityPolicy)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		if r.URL.Path == "/config.json" {
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			if r.Method == http.MethodHead {
				return
			}
			if err := json.NewEncoder(w).Encode(browserConfiguration{SignIn: signIn}); err != nil {
				return
			}
			return
		}
		name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if name == "" {
			name = "index.html"
		}
		// OpenInRoot confines symlinks and traversal to the configured asset root.
		// https://pkg.go.dev/os#OpenInRoot; ServeContent handles MIME/ranges/HEAD:
		// https://pkg.go.dev/net/http#ServeContent
		file, err := os.OpenInRoot(root, name)
		if err != nil {
			http.NotFound(w, r)
			return
		}
		defer func() { _ = file.Close() }()
		info, err := file.Stat()
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
	})
}
