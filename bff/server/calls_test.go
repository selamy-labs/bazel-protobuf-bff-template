package server_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	connect "connectrpc.com/connect/v2"
	"connectrpc.com/connect/v2/connecthttp"
	"google.golang.org/protobuf/types/known/emptypb"

	notesv1 "example.com/bfftemplate/api/template/notes/v1"
	"example.com/bfftemplate/api/template/notes/v1/notesv1connect"
	"example.com/bfftemplate/bff/adapters/memory"
	"example.com/bfftemplate/bff/server"
	testidentity "example.com/bfftemplate/bff/testing/identity"
	"github.com/selamy-labs/bazel-protobuf-bff-template/quality/calls"
)

const (
	createNote = "/template.notes.v1.NoteService/CreateNote"
	getNote    = "/template.notes.v1.NoteService/GetNote"
)

func input(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv(name)))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

type relay struct{}

func (relay) Discover(context.Context) (string, string, error) {
	return "https://issuer.example", "https://issuer.example/authorize", nil
}

func (relay) Exchange(context.Context, string, string, string, string) (string, error) {
	return "", nil
}

// composed is the handler both binaries serve, with every optional part present.
func composed() http.Handler {
	return server.NewHandler(server.Config{
		SignIn:        relay{},
		Mode:          server.ModeDev,
		AllowedOrigin: "https://app.example.com",
		Authenticator: testidentity.Authenticator{},
		Store:         memory.New(10),
		Logger:        slog.New(slog.DiscardHandler),
		Calls:         server.CallLimits{DefaultDeadline: 2 * time.Second, MaxDeadline: 10 * time.Second, MaxRequestBytes: 64 << 10},
	})
}

func credential() http.Header {
	return http.Header{"Authorization": {testidentity.Header("calls")}}
}

// TestEveryCallIsServedAndUsed holds the contract to the server and the production page. calls_policy.json
// says whether a gap fails.
func TestEveryCallIsServedAndUsed(t *testing.T) {
	report, err := calls.Check(calls.Input{
		Handler:  composed(),
		Header:   credential(),
		Contract: input(t, "CONTRACT"),
		Used:     input(t, "USED"),
		Policy:   input(t, "POLICY"),
		Now:      time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	fmt.Print(report)
	if report.Failed() {
		t.Error("the contract holds calls that are not served and used; see above")
	}
}

// partial embeds the generated type, so it compiles and registers every call, and serves only GetNote.
type partial struct {
	notesv1connect.UnimplementedNoteServiceHandler
}

func (partial) GetNote(context.Context, *notesv1.GetNoteRequest) (*notesv1.GetNoteResponse, error) {
	return &notesv1.GetNoteResponse{}, nil
}

func mounted(register func(*connect.Server)) http.Handler {
	planted := connect.NewServer()
	register(planted)
	mux := http.NewServeMux()
	connecthttp.Mount(mux, planted)
	return mux
}

func TestPlantedGapsFailARequiredCheck(t *testing.T) {
	report, err := calls.Check(calls.Input{
		Handler:  mounted(func(s *connect.Server) { notesv1connect.RegisterNoteServiceHandler(s, partial{}) }),
		Contract: input(t, "CONTRACT"),
		Used:     []byte(createNote + "\tapp.ts:1\n"),
		Policy:   []byte(`{"required": true}`),
		Now:      time.Now(),
	})
	want := []string{
		"/template.auth.v1.SignInService/ExchangeSignInCode: not served (no Connect reply: HTTP 404 text/plain), not used",
		"/template.auth.v1.SignInService/GetSignInDiscovery: not served (no Connect reply: HTTP 404 text/plain), not used",
		createNote + ": not served (unimplemented)",
		getNote + ": not used",
	}
	if err != nil || !report.Failed() || !reflect.DeepEqual(report.Problems, want) {
		t.Errorf("got %v, %q, want %q", err, report.Problems, want)
	}
}

// TestProbe plants each kind of answer in a real Connect server.
func TestProbe(t *testing.T) {
	fails := func(code connect.Code) connect.ServerFunc {
		return func(context.Context, connect.Spec, connect.ServerStream) error {
			return connect.NewError(code, "planted")
		}
	}
	sends := func(_ context.Context, _ connect.Spec, stream connect.ServerStream) error {
		return stream.Send(&emptypb.Empty{})
	}
	hangs := func(ctx context.Context, _ connect.Spec, _ connect.ServerStream) error {
		<-ctx.Done()
		return ctx.Err()
	}
	ends := func(context.Context, connect.Spec, connect.ServerStream) error { return nil }
	reads := func(_ context.Context, _ connect.Spec, stream connect.ServerStream) error {
		for {
			if err := stream.Receive(&emptypb.Empty{}); err != nil {
				if errors.Is(err, io.EOF) {
					return stream.Send(&emptypb.Empty{})
				}
				return err
			}
		}
	}
	const served, unserved, unjudged = "served", "not served", "unjudged"
	cases := []struct {
		name    string
		stream  connect.StreamType
		handler connect.ServerFunc
		want    string
	}{
		{"Answers", connect.StreamTypeUnary, sends, served},
		{"RefusesTheEmptyMessage", connect.StreamTypeUnary, fails(connect.CodeInvalidArgument), served},
		{"Unimplemented", connect.StreamTypeUnary, fails(connect.CodeUnimplemented), unserved},
		{"Unauthenticated", connect.StreamTypeUnary, fails(connect.CodeUnauthenticated), unjudged},
		{"HidesItsError", connect.StreamTypeUnary, fails(connect.CodeInternal), unjudged},
		{"Hangs", connect.StreamTypeUnary, hangs, unjudged},
		{"StreamSends", connect.StreamTypeServer, sends, served},
		{"StreamEnds", connect.StreamTypeServer, ends, served},
		{"StreamHangs", connect.StreamTypeServer, hangs, unjudged},
		{"StreamUnimplemented", connect.StreamTypeServer, fails(connect.CodeUnimplemented), unserved},
		{"StreamUnauthenticated", connect.StreamTypeServer, fails(connect.CodeUnauthenticated), unjudged},
		{"ClientStream", connect.StreamTypeClient, reads, served},
		{"Bidirectional", connect.StreamTypeBidi, reads, served},
	}
	// Arrange
	var contract []calls.Call
	handler := mounted(func(s *connect.Server) {
		for _, tc := range cases {
			procedure := "/planted.v1.Planted/" + tc.name
			contract = append(contract, calls.Call{Procedure: procedure, Streaming: tc.stream != connect.StreamTypeUnary})
			s.Register(connect.Method{Spec: connect.Spec{Procedure: procedure, StreamType: tc.stream}, Handler: tc.handler})
		}
	})
	// Act
	answers := calls.Probe(handler, contract, nil, 500*time.Millisecond)
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			answer, got := answers[contract[i].Procedure], unserved
			switch {
			case answer.Served:
				got = served
			case answer.Unjudged:
				got = unjudged
			}
			// Assert
			if got != tc.want {
				t.Errorf("%s (%s), want %s", got, answer.Detail, tc.want)
			}
		})
	}
}

func TestPublicContractDiscoversAnAddedSchema(t *testing.T) {
	// Arrange
	descriptor := input(t, "PLANTED_CONTRACT")
	want := []calls.Call{{Procedure: "/testdata.contract.other.v1.OtherService/ReadOther"}}

	// Act
	got, err := calls.ParseContract(descriptor)
	if err != nil {
		t.Fatal(err)
	}

	// Assert
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}

func TestProductionCallAnalysisIncludesTheProductionSignIn(t *testing.T) {
	// Arrange
	report := input(t, "USED")
	const discovery = "/template.auth.v1.SignInService/GetSignInDiscovery"

	// Act
	used, err := calls.ParseUsed(report)
	if err != nil {
		t.Fatal(err)
	}

	// Assert
	if len(used[discovery]) == 0 {
		t.Fatal("the build's call analysis did not see production sign-in")
	}
}
