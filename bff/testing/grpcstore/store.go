package grpcstore

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	"google.golang.org/protobuf/types/known/timestamppb"

	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/ports"
)

const defaultCallTimeout = 5 * time.Second

// Store adapts a remote loopback NoteService gRPC endpoint to ports.Store over HTTP/2 h2c.
type Store struct {
	client      notesv1connect.NoteServiceClient
	transport   *http.Transport
	token       string
	callTimeout time.Duration
}

// Open validates that endpoint is a loopback http://host:port URL and constructs a BFF-authenticated gRPC Store client.
func Open(endpoint, callerToken string) (*Store, error) {
	normalized, err := normalizeLoopbackEndpoint(endpoint)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(callerToken) == "" {
		return nil, errors.New("grpc caller token is required")
	}
	protocols := new(http.Protocols)
	protocols.SetUnencryptedHTTP2(true)
	transport := &http.Transport{
		Protocols:           protocols,
		DialContext:         (&net.Dialer{Timeout: defaultCallTimeout}).DialContext,
		IdleConnTimeout:     30 * time.Second,
		MaxIdleConnsPerHost: 16,
	}
	httpClient := &http.Client{Transport: transport}
	client := notesv1connect.NewNoteServiceClient(
		connect.NewClient(
			connecthttp.NewTransport(httpClient, normalized, connecthttp.WithGRPC()),
		),
	)
	return &Store{
		client:      client,
		transport:   transport,
		token:       strings.TrimSpace(callerToken),
		callTimeout: defaultCallTimeout,
	}, nil
}

func (s *Store) withCallDeadline(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(ctx, s.callTimeout)
}

func (s *Store) put(ctx context.Context, note ports.Note, ifAbsent bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	callCtx, cancel := s.withCallDeadline(ctx)
	defer cancel()
	reqCtx, info := connect.NewClientContext(callCtx)
	info.RequestHeader().Set(OwnerHeader, note.Owner)
	info.RequestHeader().Set(CallerTokenHeader, s.token)
	if ifAbsent {
		info.RequestHeader().Set(IfAbsentHeader, "1")
	}
	_, err := s.client.CreateNote(reqCtx, &notesv1.CreateNoteRequest{
		Note: &notesv1.Note{
			Name:       namePrefix + note.ID,
			Title:      note.Title,
			Body:       note.Body,
			CreateTime: timestamppb.New(note.CreateTime),
		},
	})
	return mapRPCError(callCtx, err)
}

// Put writes note to the downstream Notes gRPC owner.
func (s *Store) Put(ctx context.Context, note ports.Note) error {
	return s.put(ctx, note, false)
}

// PutIfAbsent writes note to the downstream Notes gRPC owner only if absent.
func (s *Store) PutIfAbsent(ctx context.Context, note ports.Note) error {
	return s.put(ctx, note, true)
}

// Get reads owner's note from the downstream Notes gRPC owner.
func (s *Store) Get(ctx context.Context, owner, id string) (ports.Note, error) {
	if err := ctx.Err(); err != nil {
		return ports.Note{}, err
	}
	callCtx, cancel := s.withCallDeadline(ctx)
	defer cancel()
	reqCtx := withBFFCaller(callCtx, owner, s.token)
	resp, err := s.client.GetNote(reqCtx, &notesv1.GetNoteRequest{Name: namePrefix + id})
	if err != nil {
		return ports.Note{}, mapRPCError(callCtx, err)
	}
	got := resp.GetNote()
	createTime := time.Time{}
	if got.GetCreateTime() != nil {
		createTime = got.GetCreateTime().AsTime().UTC()
	}
	return ports.Note{
		Owner:      owner,
		ID:         id,
		Title:      got.GetTitle(),
		Body:       got.GetBody(),
		CreateTime: createTime,
	}, nil
}

func withBFFCaller(ctx context.Context, owner, callerToken string) context.Context {
	reqCtx, info := connect.NewClientContext(ctx)
	info.RequestHeader().Set(OwnerHeader, owner)
	info.RequestHeader().Set(CallerTokenHeader, callerToken)
	return reqCtx
}

func mapRPCError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	var connectErr *connect.Error
	if !errors.As(err, &connectErr) {
		return fmt.Errorf("%w: %v", ports.ErrUnavailable, err)
	}
	switch connectErr.Code() {
	case connect.CodeNotFound:
		return ports.ErrNotFound
	case connect.CodeAlreadyExists:
		return ports.ErrAlreadyExists
	case connect.CodeUnavailable:
		return fmt.Errorf("%w: %v", ports.ErrUnavailable, connectErr)
	case connect.CodeDeadlineExceeded:
		return fmt.Errorf("%w: %v", context.DeadlineExceeded, connectErr)
	case connect.CodeCanceled:
		return fmt.Errorf("%w: %v", context.Canceled, connectErr)
	default:
		return connectErr
	}
}

func normalizeLoopbackEndpoint(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("grpc endpoint: %w", err)
	}
	if parsed.Scheme != "http" || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("grpc endpoint %q must be a bare http://loopback:port URL", raw)
	}
	if parsed.Path != "" && parsed.Path != "/" {
		return "", fmt.Errorf("grpc endpoint %q must not contain a path", raw)
	}
	if err := validateLoopbackAddr(parsed.Host); err != nil {
		return "", err
	}
	return "http://" + parsed.Host, nil
}
