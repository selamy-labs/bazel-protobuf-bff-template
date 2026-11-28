package notesprivacy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/ports"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	authBearerPrefix  = "Bearer test-identity."
	noteNamePrefix    = "notes/"
	noteServicePrefix = "/template.notes.v1.NoteService/"
	grpcContentType   = "application/grpc"
)

// SeedNote declares an initial note stored in FakeOwner before serving starts.
type SeedNote struct {
	Owner      string
	ID         string
	Title      string
	Body       string
	CreateTime time.Time
}

// OwnerConfig configures a stateful fake Notes gRPC owner instance.
type OwnerConfig struct {
	ListenAddr  string
	Initial     []SeedNote
	WireLogPath string
	Clock       func() time.Time
}

// WireEvent records wire-level RPC metadata observed by FakeOwner without exposing note content.
type WireEvent struct {
	Seq                int64  `json:"seq"`
	Procedure          string `json:"procedure"`
	Protocol           string `json:"protocol"`
	Codec              string `json:"codec,omitempty"`
	HTTPProto          string `json:"httpProto"`
	HTTPMethod         string `json:"httpMethod"`
	ContentType        string `json:"contentType"`
	CallerSubject      string `json:"callerSubject"`
	NoteName           string `json:"noteName,omitempty"`
	ConnectCode        string `json:"connectCode,omitempty"`
	GRPCStatus         int    `json:"grpcStatus"`
	DeniedForeignOwner bool   `json:"deniedForeignOwner,omitempty"`
}

type noteKey struct {
	owner string
	id    string
}

type wireHTTPKey struct{}

type wireHTTPMeta struct {
	proto       string
	method      string
	contentType string
}

// FakeOwner is a stateful, owner-scoped in-memory NoteService handler served over HTTP/2 gRPC.
type FakeOwner struct {
	server      *http.Server
	listener    net.Listener
	baseURL     string
	wireLogPath string
	clock       func() time.Time
	serveDone   chan error

	mu     sync.Mutex
	notes  map[noteKey]ports.Note
	byID   map[string]map[string]struct{}
	nextID int64
	seq    int64
	events []WireEvent
}

// StartFakeOwner starts FakeOwner on cfg.ListenAddr (default 127.0.0.1:0) with unencrypted HTTP/2 enabled.
func StartFakeOwner(cfg OwnerConfig) (*FakeOwner, error) {
	addr := cfg.ListenAddr
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	clock := cfg.Clock
	if clock == nil {
		clock = func() time.Time { return time.Now().UTC() }
	}
	owner := &FakeOwner{
		wireLogPath: cfg.WireLogPath,
		clock:       clock,
		serveDone:   make(chan error, 1),
		notes:       make(map[noteKey]ports.Note),
		byID:        make(map[string]map[string]struct{}),
	}
	if err := owner.seedInitial(cfg.Initial); err != nil {
		return nil, err
	}
	return owner, owner.listenAndServe(addr)
}

func (f *FakeOwner) seedInitial(initial []SeedNote) error {
	for _, seed := range initial {
		id := strings.TrimSpace(seed.ID)
		if seed.Owner == "" || id == "" || strings.TrimSpace(seed.Title) == "" {
			return fmt.Errorf("notesprivacy fake owner: invalid seed note (%q, %q)", seed.Owner, seed.ID)
		}
		ts := seed.CreateTime
		if ts.IsZero() {
			ts = f.clock().UTC()
		}
		f.putLocked(ports.Note{
			Owner:      seed.Owner,
			ID:         id,
			Title:      seed.Title,
			Body:       seed.Body,
			CreateTime: ts.UTC(),
		})
	}
	return nil
}

func (f *FakeOwner) listenAndServe(addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return fmt.Errorf("notesprivacy fake owner listen: %w", err)
	}
	connectSrv := connect.NewServer()
	notesv1connect.RegisterNoteServiceHandler(connectSrv, f)

	mux := http.NewServeMux()
	connecthttp.Mount(mux, connectSrv)

	var protos http.Protocols
	protos.SetHTTP1(true)
	protos.SetUnencryptedHTTP2(true)

	srv := &http.Server{
		Handler:           f.wireMiddleware(mux),
		Protocols:         &protos,
		ReadHeaderTimeout: 5 * time.Second,
	}
	f.listener = ln
	f.server = srv
	f.baseURL = "http://" + ln.Addr().String()
	go func() {
		f.serveDone <- srv.Serve(ln)
	}()
	return nil
}

// URL returns the base http://host:port address of FakeOwner.
func (f *FakeOwner) URL() string {
	return f.baseURL
}

// Events returns a snapshot of wire events recorded by FakeOwner.
func (f *FakeOwner) Events() []WireEvent {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]WireEvent, len(f.events))
	copy(out, f.events)
	return out
}

// Close gracefully stops FakeOwner and waits briefly for the HTTP server goroutine to exit.
func (f *FakeOwner) Close() error {
	if f.server == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	shutdownErr := f.server.Shutdown(ctx)
	serveErr := <-f.serveDone
	if shutdownErr != nil {
		return shutdownErr
	}
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		return serveErr
	}
	return nil
}

// CreateNote stores a note under the authenticated caller's ownership boundary.
func (f *FakeOwner) CreateNote(
	ctx context.Context,
	req *notesv1.CreateNoteRequest,
) (*notesv1.CreateNoteResponse, error) {
	subject, authErr := subjectFromContext(ctx)
	if authErr != nil {
		f.recordConnectCall(ctx, notesv1connect.NoteServiceCreateNoteProcedure, "", "", authErr, false)
		return nil, authErr
	}
	inNote := req.GetNote()
	if inNote == nil || strings.TrimSpace(inNote.GetTitle()) == "" {
		argErr := connect.NewError(connect.CodeInvalidArgument, "note title is required")
		f.recordConnectCall(ctx, notesv1connect.NoteServiceCreateNoteProcedure, subject, "", argErr, false)
		return nil, argErr
	}
	id, parseErr := f.resolveCreateID(inNote.GetName())
	if parseErr != nil {
		argErr := connect.NewError(connect.CodeInvalidArgument, parseErr.Error())
		f.recordConnectCall(ctx, notesv1connect.NoteServiceCreateNoteProcedure, subject, inNote.GetName(), argErr, false)
		return nil, argErr
	}
	ts := f.clock().UTC()
	if inNote.GetCreateTime() != nil {
		ts = inNote.GetCreateTime().AsTime().UTC()
	}
	stored := ports.Note{
		Owner:      subject,
		ID:         id,
		Title:      inNote.GetTitle(),
		Body:       inNote.GetBody(),
		CreateTime: ts,
	}
	f.mu.Lock()
	f.putLocked(stored)
	f.mu.Unlock()

	noteName := noteNamePrefix + id
	f.recordConnectCall(ctx, notesv1connect.NoteServiceCreateNoteProcedure, subject, noteName, nil, false)
	return &notesv1.CreateNoteResponse{Note: toProtoNote(stored)}, nil
}

// GetNote returns a note only when owned by the authenticated caller; otherwise returns not_found.
func (f *FakeOwner) GetNote(
	ctx context.Context,
	req *notesv1.GetNoteRequest,
) (*notesv1.GetNoteResponse, error) {
	subject, authErr := subjectFromContext(ctx)
	if authErr != nil {
		f.recordConnectCall(ctx, notesv1connect.NoteServiceGetNoteProcedure, "", req.GetName(), authErr, false)
		return nil, authErr
	}
	id, parseErr := parseNoteID(req.GetName())
	if parseErr != nil {
		argErr := connect.NewError(connect.CodeInvalidArgument, parseErr.Error())
		f.recordConnectCall(ctx, notesv1connect.NoteServiceGetNoteProcedure, subject, req.GetName(), argErr, false)
		return nil, argErr
	}

	f.mu.Lock()
	note, found := f.notes[noteKey{owner: subject, id: id}]
	deniedForeign := !found && len(f.byID[id]) > 0
	f.mu.Unlock()

	if !found {
		nfErr := connect.NewError(connect.CodeNotFound, "note not found")
		f.recordConnectCall(ctx, notesv1connect.NoteServiceGetNoteProcedure, subject, req.GetName(), nfErr, deniedForeign)
		return nil, nfErr
	}
	f.recordConnectCall(ctx, notesv1connect.NoteServiceGetNoteProcedure, subject, noteNamePrefix+id, nil, false)
	return &notesv1.GetNoteResponse{Note: toProtoNote(note)}, nil
}

func (f *FakeOwner) resolveCreateID(rawName string) (string, error) {
	if rawName != "" {
		return parseNoteID(rawName)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextID++
	return fmt.Sprintf("owner-note-%d", f.nextID), nil
}

func (f *FakeOwner) putLocked(note ports.Note) {
	f.notes[noteKey{owner: note.Owner, id: note.ID}] = note
	owners := f.byID[note.ID]
	if owners == nil {
		owners = make(map[string]struct{})
		f.byID[note.ID] = owners
	}
	owners[note.Owner] = struct{}{}
}

func (f *FakeOwner) wireMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		meta := wireHTTPMeta{
			proto:       r.Proto,
			method:      r.Method,
			contentType: r.Header.Get("Content-Type"),
		}
		ctx := context.WithValue(r.Context(), wireHTTPKey{}, meta)
		next.ServeHTTP(w, r.WithContext(ctx))

		if isKnownNoteProcedure(r.URL.Path) || !strings.HasPrefix(r.URL.Path, noteServicePrefix) {
			return
		}
		protocol := "connect"
		if strings.HasPrefix(meta.contentType, grpcContentType) {
			protocol = "grpc"
		}
		f.appendWireEvent(WireEvent{
			Procedure:     r.URL.Path,
			Protocol:      protocol,
			HTTPProto:     meta.proto,
			HTTPMethod:    meta.method,
			ContentType:   meta.contentType,
			CallerSubject: parseBearerToken(r.Header.Get("Authorization")),
			ConnectCode:   connect.CodeUnimplemented.String(),
			GRPCStatus:    grpcStatusForCode(connect.CodeUnimplemented),
		})
	})
}

func isKnownNoteProcedure(path string) bool {
	return path == notesv1connect.NoteServiceCreateNoteProcedure ||
		path == notesv1connect.NoteServiceGetNoteProcedure
}

func (f *FakeOwner) recordConnectCall(
	ctx context.Context,
	procedure string,
	subject string,
	noteName string,
	callErr error,
	deniedForeign bool,
) {
	event := WireEvent{
		Procedure:          procedure,
		CallerSubject:      subject,
		NoteName:           noteName,
		DeniedForeignOwner: deniedForeign,
	}
	if info, ok := connect.CallInfoForServerContext(ctx); ok {
		event.Protocol = info.Protocol
		event.Codec = info.Codec
	}
	if meta, ok := ctx.Value(wireHTTPKey{}).(wireHTTPMeta); ok {
		event.HTTPProto = meta.proto
		event.HTTPMethod = meta.method
		event.ContentType = meta.contentType
	}
	if callErr != nil {
		code := connect.CodeOf(callErr)
		event.ConnectCode = code.String()
		event.GRPCStatus = grpcStatusForCode(code)
	}
	f.appendWireEvent(event)
}

func (f *FakeOwner) appendWireEvent(event WireEvent) {
	f.mu.Lock()
	f.seq++
	event.Seq = f.seq
	f.events = append(f.events, event)
	logPath := f.wireLogPath
	f.mu.Unlock()

	writeWireLogLine(logPath, event)
}

func writeWireLogLine(logPath string, event WireEvent) {
	if logPath == "" {
		return
	}
	line, marshalErr := json.Marshal(event)
	if marshalErr != nil {
		return
	}
	file, openErr := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if openErr != nil {
		return
	}
	_, writeErr := file.Write(append(line, '\n'))
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil {
		return
	}
}

func subjectFromContext(ctx context.Context) (string, error) {
	info, ok := connect.CallInfoForServerContext(ctx)
	if !ok {
		return "", connect.NewError(connect.CodeUnauthenticated, "missing call metadata")
	}
	subject := parseBearerToken(info.RequestHeader().Get("Authorization"))
	if subject == "" {
		return "", connect.NewError(connect.CodeUnauthenticated, "invalid or missing authorization token")
	}
	return subject, nil
}

func parseBearerToken(header string) string {
	if !strings.HasPrefix(header, authBearerPrefix) {
		return ""
	}
	raw := strings.TrimSpace(strings.TrimPrefix(header, authBearerPrefix))
	if raw == "" || strings.ContainsAny(raw, " \t\r\n") {
		return ""
	}
	subject, unescapeErr := url.PathUnescape(raw)
	if unescapeErr != nil || subject == "" {
		return ""
	}
	return subject
}

func parseNoteID(name string) (string, error) {
	if !strings.HasPrefix(name, noteNamePrefix) {
		return "", errors.New("note name must start with notes/")
	}
	raw := strings.TrimPrefix(name, noteNamePrefix)
	if raw == "" {
		return "", errors.New("note id must be non-empty")
	}
	id, unescapeErr := url.PathUnescape(raw)
	if unescapeErr != nil || id == "" {
		return "", errors.New("note id must be valid escaped identifier")
	}
	return id, nil
}

func toProtoNote(note ports.Note) *notesv1.Note {
	return &notesv1.Note{
		Name:       noteNamePrefix + url.PathEscape(note.ID),
		Title:      note.Title,
		Body:       note.Body,
		CreateTime: timestamppb.New(note.CreateTime.UTC()),
	}
}

func grpcStatusForCode(code connect.Code) int {
	switch code {
	case connect.CodeInvalidArgument:
		return 3
	case connect.CodeNotFound:
		return 5
	case connect.CodeUnimplemented:
		return 12
	case connect.CodeUnavailable:
		return 14
	case connect.CodeUnauthenticated:
		return 16
	default:
		return int(code)
	}
}
