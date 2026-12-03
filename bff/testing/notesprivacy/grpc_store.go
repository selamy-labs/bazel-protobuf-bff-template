package notesprivacy

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/ports"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// GRPCStore implements ports.Store against FakeOwner using HTTP/2 gRPC transport.
type GRPCStore struct {
	transport *http.Transport
	client    notesv1connect.NoteServiceClient
}

// NewGRPCStore dials a stateful FakeOwner base URL over unencrypted HTTP/2 gRPC.
func NewGRPCStore(baseURL string) (*GRPCStore, error) {
	parsed, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return nil, fmt.Errorf("notesprivacy grpc store: invalid base URL %q", baseURL)
	}
	var protos http.Protocols
	protos.SetUnencryptedHTTP2(true)

	httpTransport := &http.Transport{Protocols: &protos}
	httpClient := &http.Client{Transport: httpTransport}
	connTransport := connecthttp.NewTransport(
		httpClient,
		strings.TrimRight(parsed.String(), "/"),
		connecthttp.WithGRPC(),
	)
	return &GRPCStore{
		transport: httpTransport,
		client:    notesv1connect.NewNoteServiceClient(connect.NewClient(connTransport)),
	}, nil
}

// CloseIdleConnections releases idle HTTP/2 connections held by the underlying transport.
func (s *GRPCStore) CloseIdleConnections() {
	if s != nil && s.transport != nil {
		s.transport.CloseIdleConnections()
	}
}

// Put persists note via NoteService.CreateNote using the note owner's bearer token.
func (s *GRPCStore) Put(ctx context.Context, note ports.Note) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if note.Owner == "" || note.ID == "" {
		return fmt.Errorf("notesprivacy grpc store: invalid note identity (%q, %q)", note.Owner, note.ID)
	}
	callCtx, callInfo := connect.NewClientContext(ctx)
	callInfo.RequestHeader().Set("Authorization", authBearerPrefix+url.PathEscape(note.Owner))

	pbNote := &notesv1.Note{
		Name:  noteNamePrefix + url.PathEscape(note.ID),
		Title: note.Title,
		Body:  note.Body,
	}
	if !note.CreateTime.IsZero() {
		pbNote.CreateTime = timestamppb.New(note.CreateTime.UTC())
	}
	_, callErr := s.client.CreateNote(callCtx, &notesv1.CreateNoteRequest{Note: pbNote})
	return mapStoreError(ctx, callErr)
}

// Get loads a note owned by owner via NoteService.GetNote using owner's bearer token.
func (s *GRPCStore) Get(ctx context.Context, owner, id string) (ports.Note, error) {
	if err := ctx.Err(); err != nil {
		return ports.Note{}, err
	}
	if owner == "" || id == "" {
		return ports.Note{}, ports.ErrNotFound
	}
	callCtx, callInfo := connect.NewClientContext(ctx)
	callInfo.RequestHeader().Set("Authorization", authBearerPrefix+url.PathEscape(owner))

	resp, callErr := s.client.GetNote(callCtx, &notesv1.GetNoteRequest{Name: noteNamePrefix + url.PathEscape(id)})
	if callErr != nil {
		return ports.Note{}, mapStoreError(ctx, callErr)
	}
	pbNote := resp.GetNote()
	if pbNote == nil {
		return ports.Note{}, ports.ErrNotFound
	}
	var createdAt time.Time
	if pbNote.GetCreateTime() != nil {
		createdAt = pbNote.GetCreateTime().AsTime().UTC()
	}
	return ports.Note{
		Owner:      owner,
		ID:         id,
		Title:      pbNote.GetTitle(),
		Body:       pbNote.GetBody(),
		CreateTime: createdAt,
	}, nil
}

func mapStoreError(ctx context.Context, err error) error {
	if err == nil {
		return nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	var connectErr *connect.Error
	if !errors.As(err, &connectErr) {
		return fmt.Errorf("%w: %w", ports.ErrUnavailable, err)
	}
	switch connect.CodeOf(err) {
	case connect.CodeNotFound:
		return ports.ErrNotFound
	case connect.CodeUnavailable:
		return ports.ErrUnavailable
	case connect.CodeCanceled:
		return context.Canceled
	case connect.CodeDeadlineExceeded:
		return context.DeadlineExceeded
	default:
		return err
	}
}
