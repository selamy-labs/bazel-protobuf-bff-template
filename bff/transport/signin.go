package transport

import (
	"context"

	connect "connectrpc.com/connect/v2"

	authv1 "example.com/bfftemplate/api/template/auth/v1"
)

// SignInRelay mediates browser OIDC discovery and authorization-code exchange through the BFF.
type SignInRelay interface {
	Discover(ctx context.Context) (issuer, authorizationEndpoint string, err error)
	Exchange(ctx context.Context, code, redirectURI, clientID, codeVerifier string) (idToken string, err error)
}

type signIn struct{ relay SignInRelay }

func (s signIn) GetSignInDiscovery(ctx context.Context, req *authv1.GetSignInDiscoveryRequest) (*authv1.GetSignInDiscoveryResponse, error) {
	if err := validate(req); err != nil {
		return nil, err
	}
	if issuer, authURL, err := s.relay.Discover(ctx); err == nil {
		return &authv1.GetSignInDiscoveryResponse{Issuer: issuer, AuthorizationEndpoint: authURL}, nil
	}
	return nil, signInError(ctx, "sign-in discovery is unavailable")
}

func (s signIn) ExchangeSignInCode(ctx context.Context, req *authv1.ExchangeSignInCodeRequest) (*authv1.ExchangeSignInCodeResponse, error) {
	if err := validate(req); err != nil {
		return nil, err
	}
	if idToken, err := s.relay.Exchange(ctx, req.GetCode(), req.GetRedirectUri(), req.GetClientId(), req.GetCodeVerifier()); err == nil && idToken != "" {
		return &authv1.ExchangeSignInCodeResponse{IdToken: idToken}, nil
	}
	return nil, signInError(ctx, "sign-in token exchange is unavailable")
}

func signInError(ctx context.Context, msg string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return connect.NewError(connect.CodeUnavailable, msg)
}
