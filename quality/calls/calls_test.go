package calls

import (
	"encoding/json"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/quick"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"
)

const (
	alpha = "/t.v1.S/Alpha"
	beta  = "/t.v1.S/Beta"
)

var (
	today    = time.Date(2030, 1, 31, 23, 59, 0, 0, time.UTC)
	contract = []Call{{Procedure: alpha}, {Procedure: beta}}
	served   = map[string]Answer{alpha: {Served: true}, beta: {Served: true}}
	used     = map[string][]string{alpha: {"app.ts:1"}, beta: {"app.ts:2"}}
)

func policy(t *testing.T, text string) Policy {
	t.Helper()
	parsed, err := ParsePolicy([]byte(text))
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestJudge(t *testing.T) {
	const required = `{"required": true, "known": [], "exceptions": []}`
	exception := `{"required": true, "exceptions": [{"call": "` + beta + `", "gap": "not-used", "issue": "#12", "until": "2030-01-31"}]}`
	known := `{"required": true, "known": [{"call": "` + beta + `", "gap": "not-used"}]}`
	onlyAlpha := map[string][]string{alpha: {"app.ts:1"}}
	cases := []struct {
		name    string
		answers map[string]Answer
		used    map[string][]string
		policy  string
		now     time.Time
		want    []string
		failed  bool
	}{
		{"all served and used", served, used, required, today, nil, false},
		{"nobody serves it", map[string]Answer{alpha: {Served: true}, beta: {Detail: "unimplemented"}}, used, required, today, []string{beta + ": not served (unimplemented)"}, true},
		{"nobody uses it", served, onlyAlpha, required, today, []string{beta + ": not used"}, true},
		{"both", map[string]Answer{alpha: {Served: true}, beta: {Detail: "unimplemented"}}, onlyAlpha, required, today, []string{beta + ": not served (unimplemented), not used"}, true},
		{"an answer that proves nothing", map[string]Answer{alpha: {Served: true}, beta: {Unjudged: true, Detail: "x"}}, used, required, today, []string{beta + ": cannot tell whether it is served (x)"}, true},
		{"report only", served, onlyAlpha, `{"required": false}`, today, []string{beta + ": not used"}, false},
		{"known", served, onlyAlpha, known, today, nil, false},
		{"an exception on its last day", served, onlyAlpha, exception, today, nil, false},
		{"an expired exception", served, onlyAlpha, exception, today.Add(time.Minute), []string{beta + ": not used [the exception for #12 ended on 2030-01-31]"}, true},
		{"an exception for another gap", map[string]Answer{alpha: {Served: true}, beta: {Detail: "x"}}, onlyAlpha, exception, today, []string{beta + ": not served (x)"}, true},
		{"a known gap that is closed", served, used, known, today, []string{beta + ": the policy lists not-used, which is no longer so; remove the entry"}, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			report := judge(contract, tc.answers, tc.used, policy(t, tc.policy), tc.now)
			if !slices.Equal(report.Problems, tc.want) || report.Failed() != tc.failed {
				t.Errorf("failed %v with %q, want %v with %q", report.Failed(), report.Problems, tc.failed, tc.want)
			}
		})
	}
}

func TestReportText(t *testing.T) {
	report := Report{Calls: 3, Required: true, Problems: []string{"a"}, Allowed: []string{"b"}}
	want := "calls: a\ncalls: allowed: b\nmeasurement: calls 3 in the contract; 1 problems, 1 allowed (required)\n"
	if got := report.String(); got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

func TestParsePolicyRefuses(t *testing.T) {
	entry := func(issue, until string) string {
		return `{"exceptions": [{"call": "/a/B", "gap": "not-used", "issue": "` + issue + `", "until": "` + until + `"}]}`
	}
	cases := map[string]struct{ text, want string }{
		"no issue":         {entry("", "2030-01-31"), "needs an issue"},
		"no end date":      {entry("#1", ""), "needs an end date"},
		"an unreal date":   {entry("#1", "2030-02-31"), "needs an end date"},
		"an unknown gap":   {`{"known": [{"call": "/a/B", "gap": "later"}]}`, "unknown gap"},
		"an unknown field": {`{"mandatory": true}`, "unknown field"},
		"a repeated entry": {`{"known": [{"call": "/a/B", "gap": "not-used"}, {"call": "/a/B", "gap": "not-used"}]}`, "listed twice"},
		"trailing text":    {`{} {}`, "text after"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParsePolicy([]byte(tc.text)); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("got %v, want an error with %q", err, tc.want)
			}
		})
	}
}

func TestParseContract(t *testing.T) {
	data, err := proto.Marshal(&descriptorpb.FileDescriptorSet{File: []*descriptorpb.FileDescriptorProto{{
		Package: proto.String("t.v1"),
		Service: []*descriptorpb.ServiceDescriptorProto{{Name: proto.String("S"), Method: []*descriptorpb.MethodDescriptorProto{
			{Name: proto.String("Beta"), ServerStreaming: proto.Bool(true)}, {Name: proto.String("Alpha")},
		}}},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := ParseContract(data)
	if want := []Call{{Procedure: alpha}, {Procedure: beta, Streaming: true}}; err != nil || !slices.Equal(got, want) {
		t.Errorf("got %v, %v, want %v", got, err, want)
	}
}

func TestCheckRefusesWhatItCannotJudge(t *testing.T) {
	good, err := proto.Marshal(&descriptorpb.FileDescriptorSet{File: []*descriptorpb.FileDescriptorProto{{
		Package: proto.String("t.v1"),
		Service: []*descriptorpb.ServiceDescriptorProto{{Name: proto.String("S"), Method: []*descriptorpb.MethodDescriptorProto{{Name: proto.String("Alpha")}}}},
	}}})
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]struct {
		input Input
		want  string
	}{
		"an empty contract":        {Input{}, "holds no call"},
		"a broken contract":        {Input{Contract: []byte("\xff")}, "contract:"},
		"a broken list of uses":    {Input{Contract: good, Used: []byte("nonsense")}, "line 1"},
		"a broken policy":          {Input{Contract: good, Policy: []byte("{")}, "policy:"},
		"a use the contract lacks": {Input{Contract: good, Used: []byte(beta + "\tapp.ts:1\n"), Policy: []byte("{}")}, "different schemas"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := Check(tc.input); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("got %v, want an error with %q", err, tc.want)
			}
		})
	}
}

// TestCompareCommand runs the built command over a real repository: the list may shrink and never grow.
func TestCompareCommand(t *testing.T) {
	const (
		file  = "calls.json"
		one   = `{"known": [{"call": "/a/B", "gap": "not-used"}]}`
		two   = `{"known": [{"call": "/a/B", "gap": "not-used"}, {"call": "/a/C", "gap": "not-used"}]}`
		on    = `{"required": true}`
		empty = `{}`
	)
	cases := []struct {
		name, base, proposal string
		code                 int
		want                 string
	}{
		{"the first list", "", two, 0, "compared nothing"},
		{"the same list", one, one, 0, "0 problems"},
		{"a shorter list", two, one, 0, "0 problems"},
		{"a longer list", one, two, 1, "/a/C not-used was added to known"},
		{"the switch turned on", empty, on, 0, "0 problems"},
		{"the switch turned off", on, empty, 1, "required went from true to false"},
		{"an unreadable proposal", one, "{", 2, "policy:"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			run := func(args ...string) {
				t.Helper()
				command := exec.Command("git", append([]string{"-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com"}, args...)...)
				if out, err := command.CombinedOutput(); err != nil {
					t.Fatalf("%v: %s", err, out)
				}
			}
			write := func(text string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, file), []byte(text), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			run("init", "-q")
			if tc.base != "" {
				write(tc.base)
			}
			run("add", "-A")
			run("commit", "-q", "--allow-empty", "-m", "base")
			write(tc.proposal)
			var text strings.Builder
			if code, err := Compare(root, "HEAD", file, &text); (err != nil) != (tc.code == 2) || (err == nil && code != tc.code) {
				t.Errorf("Compare gave %d, %v, want %d", code, err, tc.code)
			}
			command := exec.Command(filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("CALLS")), root, "HEAD", file)
			out, _ := command.CombinedOutput()
			if command.ProcessState.ExitCode() != tc.code || !strings.Contains(string(out), tc.want) {
				t.Errorf("exit %d: %s, want %d with %q", command.ProcessState.ExitCode(), out, tc.code, tc.want)
			}
		})
	}
}

func TestPolicyRejectsNonObjects(t *testing.T) {
	// Arrange: every value produced here is valid JSON and belongs to a non-object kind.
	property := func(value string, number int64, flag bool) bool {
		for _, candidate := range []any{nil, flag, value, number, []any{value, number}} {
			data, err := json.Marshal(candidate)
			if err != nil {
				t.Fatal(err)
			}

			// Act
			_, err = ParsePolicy(data)

			// Assert
			if err == nil {
				t.Logf("accepted non-object JSON %s", data)
				return false
			}
		}
		return true
	}
	config := &quick.Config{Rand: rand.New(rand.NewSource(127))}
	if err := quick.Check(property, config); err != nil {
		t.Fatal(err)
	}
}
