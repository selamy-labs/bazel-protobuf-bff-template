// Package grpcstore provides a deterministic, stateful testonly fake downstream Notes gRPC service
// and an HTTP/2 Connect gRPC store adapter implementing ports.Store over loopback (#63).
package grpcstore

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	"google.golang.org/protobuf/types/known/timestamppb"

	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/adapters/store/local"
	"example.com/bfftemplate/bff/ports"
)

// OwnerHeader carries the BFF-authenticated owner subject to the fake Notes gRPC owner.
const OwnerHeader = "x-notes-owner"

// CallerTokenHeader carries the BFF service credential proving the caller is the BFF, never a direct client.
const CallerTokenHeader = "x-bff-caller-token"

// IfAbsentHeader triggers insert-if-absent semantics on downstream CreateNote calls.
const IfAbsentHeader = "x-bff-if-absent"

const (
	servicePathPrefix = "/template.notes.v1.NoteService/"
	createNotePath    = servicePathPrefix + "CreateNote"
	getNotePath       = servicePathPrefix + "GetNote"
	requestsPath      = "/_fake/requests"
	namePrefix        = "notes/"
	maxTitleRunes     = 120
	maxBodyRunes      = 4000

	grpcStatusOK              = 0
	grpcStatusInvalidArgument = 3
	grpcStatusNotFound        = 5
	grpcStatusAlreadyExists   = 6
	grpcStatusUnimplemented   = 12
	grpcStatusUnavailable     = 14
)

var noteIDPattern = regexp.MustCompile(`\A[a-z0-9-]{1,64}\z`)

// SeedNote declares an initial note persisted before the fake owner starts serving.
type SeedNote struct {
	Owner      string    `json:"owner"`
	ID         string    `json:"id"`
	Title      string    `json:"title"`
	Body       string    `json:"body"`
	CreateTime time.Time `json:"createTime,omitempty"`
}

// OwnerConfig configures the stateful fake Notes gRPC owner.
type OwnerConfig struct {
	Addr        string
	StateDir    string
	LedgerPath  string
	SeedNotes   []SeedNote
	CallerToken string
}

// RequestRecord records one gRPC invocation received by the fake owner.
type RequestRecord struct {
	Sequence           int    `json:"sequence"`
	Procedure          string `json:"procedure"`
	Protocol           string `json:"protocol"`
	ContentType        string `json:"contentType"`
	Owner              string `json:"owner"`
	NoteName           string `json:"noteName,omitempty"`
	Status             string `json:"status"`
	GRPCStatus         int    `json:"grpcStatus"`
	DeniedForeignOwner bool   `json:"deniedForeignOwner,omitempty"`
	Timestamp          string `json:"timestamp"`
}

// OwnerSummary summarizes recorded owner gRPC calls for proof assertions.
type OwnerSummary struct {
	TotalCalls   int             `json:"totalCalls"`
	Procedures   map[string]int  `json:"procedures"`
	ContentTypes []string        `json:"contentTypes"`
	HTTPProtos   []string        `json:"httpProtos"`
	Owners       []string        `json:"owners"`
	Requests     []RequestRecord `json:"requests"`
}

// Owner is a loopback-only HTTP/2 fake downstream owner implementing template.notes.v1.NoteService.
// FAKE: runtime fake downstream Notes owner for bff-dev/CI; planned real provider is a Cloud Run template.notes.v1.NoteService gRPC owner service authenticated via BFF service-account invoker IAM (https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/60).
type Owner struct {
	listener   net.Listener
	server     *http.Server
	store      *local.Store
	ledgerPath string
	bffToken   string
	mu         sync.Mutex
	records    []RequestRecord
	noteOwners map[string]map[string]struct{}
}

type traceKey struct{}

type callTrace struct {
	owner              string
	noteName           string
	status             string
	grpcStatus         int
	deniedForeignOwner bool
}

// StartOwner validates cfg, opens durable disk storage, and starts serving gRPC over HTTP/2 h2c.
func StartOwner(cfg OwnerConfig) (*Owner, error) {
	if err := validateLoopbackAddr(cfg.Addr); err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.StateDir) == "" {
		return nil, errors.New("grpcstore owner: StateDir is required")
	}
	callerToken := strings.TrimSpace(cfg.CallerToken)
	if callerToken == "" {
		return nil, errors.New("grpcstore owner: CallerToken is required")
	}
	notesDir := filepath.Join(cfg.StateDir, "notes")
	notesStore, err := local.Open(notesDir)
	if err != nil {
		return nil, err
	}
	noteOwners, err := loadPersistedOwners(notesDir, notesStore)
	if err != nil {
		return nil, err
	}
	if err := seedOwnerStore(notesStore, cfg.SeedNotes, noteOwners); err != nil {
		return nil, err
	}
	ledgerPath := cfg.LedgerPath
	if ledgerPath == "" {
		ledgerPath = filepath.Join(cfg.StateDir, "grpc-requests.jsonl")
	}
	records, err := loadLedger(ledgerPath)
	if err != nil {
		return nil, err
	}
	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		return nil, fmt.Errorf("grpcstore owner listen: %w", err)
	}
	owner := &Owner{
		listener:   ln,
		store:      notesStore,
		ledgerPath: ledgerPath,
		bffToken:   callerToken,
		records:    records,
		noteOwners: noteOwners,
	}
	owner.server = owner.buildHTTPServer()
	go func() {
		_ = owner.server.Serve(ln)
	}()
	return owner, nil
}

func loadPersistedOwners(notesDir string, store *local.Store) (map[string]map[string]struct{}, error) {
	owners := map[string]map[string]struct{}{}
	ownerEntries, err := os.ReadDir(notesDir)
	if err != nil {
		return nil, fmt.Errorf("grpcstore owner: read notes dir: %w", err)
	}
	for _, entry := range ownerEntries {
		if !entry.IsDir() {
			continue
		}
		if err := loadOwnerDir(notesDir, entry.Name(), store, owners); err != nil {
			return nil, err
		}
	}
	return owners, nil
}

func loadOwnerDir(notesDir, ownerHex string, store *local.Store, owners map[string]map[string]struct{}) error {
	ownerBytes, err := hex.DecodeString(ownerHex)
	if err != nil || len(ownerBytes) == 0 {
		return nil
	}
	owner := string(ownerBytes)
	noteEntries, err := os.ReadDir(filepath.Join(notesDir, ownerHex))
	if err != nil {
		return fmt.Errorf("grpcstore owner: read owner dir: %w", err)
	}
	for _, entry := range noteEntries {
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		idHex, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok {
			continue
		}
		idBytes, err := hex.DecodeString(idHex)
		if err != nil || len(idBytes) == 0 {
			continue
		}
		id := string(idBytes)
		if _, err := store.Get(context.Background(), owner, id); err != nil {
			return fmt.Errorf("grpcstore owner: load persisted note %q: %w", id, err)
		}
		addNoteOwner(owners, id, owner)
	}
	return nil
}

func validateSeedNote(seed SeedNote, index int) (ports.Note, error) {
	owner := strings.TrimSpace(seed.Owner)
	title := strings.TrimSpace(seed.Title)
	if owner == "" || !noteIDPattern.MatchString(seed.ID) || title == "" ||
		utf8.RuneCountInString(title) > maxTitleRunes || utf8.RuneCountInString(seed.Body) > maxBodyRunes {
		return ports.Note{}, fmt.Errorf("grpcstore owner: invalid seed note at index %d", index)
	}
	createTime := seed.CreateTime.UTC()
	if createTime.IsZero() {
		createTime = time.Now().UTC()
	}
	return ports.Note{Owner: owner, ID: seed.ID, Title: title, Body: seed.Body, CreateTime: createTime}, nil
}

func seedOwnerStore(store *local.Store, seeds []SeedNote, owners map[string]map[string]struct{}) error {
	validated := make([]ports.Note, 0, len(seeds))
	for i, seed := range seeds {
		note, err := validateSeedNote(seed, i)
		if err != nil {
			return err
		}
		validated = append(validated, note)
	}
	ctx := context.Background()
	for _, note := range validated {
		_, getErr := store.Get(ctx, note.Owner, note.ID)
		switch {
		case getErr == nil:
		case errors.Is(getErr, ports.ErrNotFound):
			if err := store.Put(ctx, note); err != nil {
				return fmt.Errorf("grpcstore owner: seed note %q: %w", note.ID, err)
			}
		default:
			return fmt.Errorf("grpcstore owner: check seed note %q: %w", note.ID, getErr)
		}
		addNoteOwner(owners, note.ID, note.Owner)
	}
	return nil
}

func addNoteOwner(owners map[string]map[string]struct{}, id, owner string) {
	if owners[id] == nil {
		owners[id] = map[string]struct{}{}
	}
	owners[id][owner] = struct{}{}
}

func (o *Owner) recordOwner(id, owner string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	addNoteOwner(o.noteOwners, id, owner)
}

func (o *Owner) hasForeignOwner(id, caller string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	for owner := range o.noteOwners[id] {
		if owner != caller {
			return true
		}
	}
	return false
}

// Addr returns the listener's bound host:port.
func (o *Owner) Addr() string {
	return o.listener.Addr().String()
}

// Endpoint returns the loopback HTTP base URL for the fake gRPC owner.
func (o *Owner) Endpoint() string {
	return "http://" + o.Addr()
}

// CallerToken returns the BFF caller token required on every owner RPC.
func (o *Owner) CallerToken() string { return o.bffToken }

// Shutdown gracefully stops accepting new connections and closes the owner server.
func (o *Owner) Shutdown(ctx context.Context) error {
	err := o.server.Shutdown(ctx)
	closeErr := o.listener.Close()
	if err != nil {
		return err
	}
	if closeErr != nil && !errors.Is(closeErr, net.ErrClosed) {
		return closeErr
	}
	return nil
}

// Requests returns a snapshot copy of all recorded gRPC requests across restarts.
func (o *Owner) Requests() []RequestRecord {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Clone(o.records)
}

// Summary aggregates protocol, content-type, procedure, owner, and request entries.
func (o *Owner) Summary() OwnerSummary {
	records := o.Requests()
	procedures := map[string]int{}
	contentTypes := map[string]struct{}{}
	protos := map[string]struct{}{}
	owners := map[string]struct{}{}
	for _, rec := range records {
		procedures[rec.Procedure]++
		if rec.ContentType != "" {
			contentTypes[rec.ContentType] = struct{}{}
		}
		if rec.Protocol != "" {
			protos[rec.Protocol] = struct{}{}
		}
		if rec.Owner != "" {
			owners[rec.Owner] = struct{}{}
		}
	}
	return OwnerSummary{
		TotalCalls:   len(records),
		Procedures:   procedures,
		ContentTypes: sortedKeys(contentTypes),
		HTTPProtos:   sortedKeys(protos),
		Owners:       sortedKeys(owners),
		Requests:     records,
	}
}

func sortedKeys(items map[string]struct{}) []string {
	if len(items) == 0 {
		return []string{}
	}
	keys := slices.Collect(maps.Keys(items))
	slices.Sort(keys)
	return keys
}

func (o *Owner) buildHTTPServer() *http.Server {
	connectServer := connect.NewServer()
	notesv1connect.RegisterNoteServiceHandler(connectServer, &noteHandler{owner: o})
	rpcMux := http.NewServeMux()
	connecthttp.Mount(rpcMux, connectServer)

	topMux := http.NewServeMux()
	topMux.HandleFunc(requestsPath, o.handleRequests)
	topMux.Handle("/", o.recordMiddleware(rpcMux))

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)
	return &http.Server{
		Handler:           topMux,
		Protocols:         protocols,
		ReadHeaderTimeout: 5 * time.Second,
	}
}

func (o *Owner) handleRequests(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(o.Summary())
}

func (o *Owner) recordMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, servicePathPrefix) {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.Path != createNotePath && r.URL.Path != getNotePath {
			writeGRPCUnimplemented(w)
			o.appendRecord(RequestRecord{
				Procedure:   r.URL.Path,
				Protocol:    r.Proto,
				ContentType: r.Header.Get("Content-Type"),
				Owner:       strings.TrimSpace(r.Header.Get(OwnerHeader)),
				Status:      "unimplemented",
				GRPCStatus:  grpcStatusUnimplemented,
				Timestamp:   time.Now().UTC().Format(time.RFC3339Nano),
			})
			return
		}
		trace := &callTrace{owner: strings.TrimSpace(r.Header.Get(OwnerHeader))}
		ctx := context.WithValue(r.Context(), traceKey{}, trace)
		next.ServeHTTP(w, r.WithContext(ctx))
		status := trace.status
		if status == "" {
			status = "rejected"
		}
		o.appendRecord(RequestRecord{
			Procedure:          r.URL.Path,
			Protocol:           r.Proto,
			ContentType:        r.Header.Get("Content-Type"),
			Owner:              trace.owner,
			NoteName:           trace.noteName,
			Status:             status,
			GRPCStatus:         trace.grpcStatus,
			DeniedForeignOwner: trace.deniedForeignOwner,
			Timestamp:          time.Now().UTC().Format(time.RFC3339Nano),
		})
	})
}

func writeGRPCUnimplemented(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/grpc")
	w.Header().Set("Grpc-Status", "12")
	w.Header().Set("Grpc-Message", "unimplemented")
	w.WriteHeader(http.StatusOK)
}

func (o *Owner) appendRecord(rec RequestRecord) {
	o.mu.Lock()
	defer o.mu.Unlock()
	rec.Sequence = len(o.records) + 1
	o.records = append(o.records, rec)
	_ = writeLedgerLine(o.ledgerPath, rec)
}

func writeLedgerLine(path string, rec RequestRecord) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	line, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	_, err = file.Write(append(line, '\n'))
	return err
}

func loadLedger(path string) ([]RequestRecord, error) {
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("open ledger: %w", err)
	}
	defer func() { _ = file.Close() }()
	var records []RequestRecord
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		text := strings.TrimSpace(scanner.Text())
		if text == "" {
			continue
		}
		var rec RequestRecord
		if err := json.Unmarshal([]byte(text), &rec); err != nil {
			return nil, fmt.Errorf("parse ledger line: %w", err)
		}
		records = append(records, rec)
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("scan ledger: %w", err)
	}
	return records, nil
}

type noteHandler struct{ owner *Owner }

func traceFrom(ctx context.Context) *callTrace {
	trace, _ := ctx.Value(traceKey{}).(*callTrace)
	if trace == nil {
		return &callTrace{}
	}
	return trace
}

// FAKE: loopback caller-token check for the fake downstream Notes owner; planned real provider is a Cloud Run template.notes.v1.NoteService gRPC owner enforcing BFF service-account invoker IAM (https://github.com/selamy-labs/bazel-protobuf-bff-template/issues/60).
func (h *noteHandler) callerOwner(ctx context.Context) (string, error) {
	info, ok := connect.CallInfoForServerContext(ctx)
	if !ok {
		return "", connect.NewError(connect.CodeUnauthenticated, "authentication is required")
	}
	if strings.TrimSpace(info.RequestHeader().Get("Authorization")) != "" {
		return "", connect.NewError(connect.CodePermissionDenied, "direct client calls to owner are refused; connect to the BFF")
	}
	token := strings.TrimSpace(info.RequestHeader().Get(CallerTokenHeader))
	if subtle.ConstantTimeCompare([]byte(token), []byte(h.owner.bffToken)) != 1 {
		return "", connect.NewError(connect.CodeUnauthenticated, "BFF caller identity is required")
	}
	owner := strings.TrimSpace(info.RequestHeader().Get(OwnerHeader))
	if owner == "" {
		return "", connect.NewError(connect.CodeUnauthenticated, "authentication is required")
	}
	return owner, nil
}

func (h *noteHandler) CreateNote(ctx context.Context, req *notesv1.CreateNoteRequest) (*notesv1.CreateNoteResponse, error) {
	trace := traceFrom(ctx)
	owner, err := h.callerOwner(ctx)
	if err != nil {
		code := connect.CodeOf(err)
		trace.status = code.String()
		trace.grpcStatus = int(code)
		return nil, err
	}
	noteReq := req.GetNote()
	title := strings.TrimSpace(noteReq.GetTitle())
	body := noteReq.GetBody()
	if title == "" || utf8.RuneCountInString(title) > maxTitleRunes || utf8.RuneCountInString(body) > maxBodyRunes {
		trace.status = "invalid_argument"
		trace.grpcStatus = grpcStatusInvalidArgument
		return nil, connect.NewError(connect.CodeInvalidArgument, "invalid note")
	}
	id, err := resolveCreateID(noteReq.GetName())
	if err != nil {
		trace.status = "invalid_argument"
		trace.grpcStatus = grpcStatusInvalidArgument
		return nil, err
	}
	createTime := time.Now().UTC()
	if noteReq.GetCreateTime() != nil {
		createTime = noteReq.GetCreateTime().AsTime().UTC()
	}
	note := ports.Note{Owner: owner, ID: id, Title: title, Body: body, CreateTime: createTime}
	ifAbsent := false
	if info, ok := connect.CallInfoForServerContext(ctx); ok && info.RequestHeader().Get(IfAbsentHeader) == "1" {
		ifAbsent = true
	}
	var storeErr error
	if ifAbsent {
		storeErr = h.owner.store.PutIfAbsent(ctx, note)
	} else {
		storeErr = h.owner.store.Put(ctx, note)
	}
	if errors.Is(storeErr, ports.ErrAlreadyExists) {
		trace.status = "already_exists"
		trace.grpcStatus = grpcStatusAlreadyExists
		return nil, connect.NewError(connect.CodeAlreadyExists, "note already exists")
	}
	if storeErr != nil {
		trace.status = "unavailable"
		trace.grpcStatus = grpcStatusUnavailable
		return nil, connect.NewError(connect.CodeUnavailable, "store unavailable")
	}
	h.owner.recordOwner(id, owner)
	protoNote := noteToProto(note)
	trace.noteName = protoNote.GetName()
	trace.status = "ok"
	trace.grpcStatus = grpcStatusOK
	return &notesv1.CreateNoteResponse{Note: protoNote}, nil
}

func (h *noteHandler) GetNote(ctx context.Context, req *notesv1.GetNoteRequest) (*notesv1.GetNoteResponse, error) {
	trace := traceFrom(ctx)
	owner, err := h.callerOwner(ctx)
	if err != nil {
		code := connect.CodeOf(err)
		trace.status = code.String()
		trace.grpcStatus = int(code)
		return nil, err
	}
	id, ok := parseNoteName(req.GetName())
	if !ok {
		trace.status = "invalid_argument"
		trace.grpcStatus = grpcStatusInvalidArgument
		return nil, connect.NewError(connect.CodeInvalidArgument, "invalid note name")
	}
	note, err := h.owner.store.Get(ctx, owner, id)
	if errors.Is(err, ports.ErrNotFound) {
		trace.noteName = namePrefix + id
		trace.status = "not_found"
		trace.grpcStatus = grpcStatusNotFound
		trace.deniedForeignOwner = h.owner.hasForeignOwner(id, owner)
		return nil, connect.NewError(connect.CodeNotFound, "note not found")
	}
	if err != nil {
		trace.status = "unavailable"
		trace.grpcStatus = grpcStatusUnavailable
		return nil, connect.NewError(connect.CodeUnavailable, "store unavailable")
	}
	protoNote := noteToProto(note)
	trace.noteName = protoNote.GetName()
	trace.status = "ok"
	trace.grpcStatus = grpcStatusOK
	return &notesv1.GetNoteResponse{Note: protoNote}, nil
}

func resolveCreateID(name string) (string, error) {
	if name == "" {
		return newNoteID(), nil
	}
	id, ok := parseNoteName(name)
	if !ok {
		return "", connect.NewError(connect.CodeInvalidArgument, "invalid note name")
	}
	return id, nil
}

func parseNoteName(name string) (string, bool) {
	id, found := strings.CutPrefix(name, namePrefix)
	if !found || !noteIDPattern.MatchString(id) {
		return "", false
	}
	return id, true
}

func noteToProto(note ports.Note) *notesv1.Note {
	return &notesv1.Note{
		Name:       namePrefix + note.ID,
		Title:      note.Title,
		Body:       note.Body,
		CreateTime: timestamppb.New(note.CreateTime),
	}
}

func newNoteID() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

func validateLoopbackAddr(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("grpcstore owner: %w", err)
	}
	ip := net.ParseIP(host)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("grpcstore owner: %q is not a loopback IP address", addr)
	}
	return nil
}
