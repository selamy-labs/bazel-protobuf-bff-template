package runner

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/selamy-labs/bazel-protobuf-bff-template/quality/proto/registrypb"
)

func TestBoundCallsPolicyComparesWithTheTrustedBase(t *testing.T) {
	const policy = "bff/server/calls_policy.json"
	const required = `{"required": true, "known": []}`
	cases := []struct {
		name, proposal string
		state          State
		message        string
	}{
		{"unchanged", required, Passed, "0 problems"},
		{"known list grew", `{"required": true, "known": [{"call": "/a/B", "gap": "not-used"}]}`, Failed, "was added to known"},
		{"required mode disabled", `{"required": false}`, Failed, "required went from true to false"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Arrange: real Git and the real evaluator, with a launcher in the trusted base.
			registry := realRegistry(t)
			registry.Checks = slices.DeleteFunc(registry.Checks, func(check *registrypb.Check) bool {
				return check.GetId() != "calls-from-base"
			})
			h := newHarness(t)
			h.write(policy, required)
			h.write("quality/calls/trusted", "")
			const wrapper = "tools/bootstrap/bazel.sh"
			callBin := filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("CALLS_EVALUATOR"))
			h.writeAbs(filepath.Join(h.dir, wrapper), fmt.Sprintf(`#!/bin/bash
[[ "${!#}" == "@bff_template_quality//calls:calls_bin" ]] || exit 1
path=bazel-bin/external/bff_template_quality+/calls/calls_bin_
mkdir -p "$path"
cp %q "$path/calls_bin"
`, callBin), 0o755)
			h.git("add", "-A")
			h.git("commit", "-qm", "base")
			base := h.git("rev-parse", "HEAD")
			h.write(policy, tc.proposal)
			h.writeAbs(filepath.Join(h.dir, wrapper), "#!/bin/sh\nexit 0\n", 0o755)
			scratch := t.TempDir()
			e := execution{
				options: Options{
					Registry: registry, Stage: registrypb.Stage_STAGE_FULL, Shard: "policy",
					Root: h.dir, Wrapper: wrapper, Isolation: "weakened", Stdout: io.Discard,
					Env: append(gitEnv(), "XDG_CACHE_HOME="+scratch),
					Tools: map[string]string{
						"FROM_BASE": filepath.Join(os.Getenv("TEST_SRCDIR"), os.Getenv("FROM_BASE")),
					},
				},
				base: Base{Revision: base}, inputs: &Inputs{Root: h.dir},
				scratch: scratch, log: filepath.Join(scratch, "bazel.log"),
			}

			// Act
			results := e.run(context.Background())
			var got []string
			for _, result := range results {
				got = append(got, fmt.Sprintf("%s %s %t", result.Check, result.State, strings.Contains(result.output, tc.message)))
			}

			// Assert
			want := []string{fmt.Sprintf("calls-from-base %s true", tc.state)}
			if !slices.Equal(got, want) {
				t.Fatalf("got %v, want %v. Diagnostics: %+v", got, want, results)
			}
		})
	}
}
