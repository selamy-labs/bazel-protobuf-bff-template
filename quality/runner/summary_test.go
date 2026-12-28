package runner

import (
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/quick"

	"github.com/selamy-labs/bazel-protobuf-bff-template/quality/proto/registrypb"
)

func summaryOf(t *testing.T, lines ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bazel.log")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return summaryLines(path)
}

func TestPlanBazelRequestsErrorTestOutput(t *testing.T) {
	// Arrange: beta runs `bazel test`, and alpha runs `bazel coverage`.
	registry, err := ParseRegistry([]byte(legRegistry(native("floor", "true", `after_bazel: true shard: "alpha" needs_coverage: true`))))
	if err != nil {
		t.Fatal(err)
	}
	for _, shard := range []string{"alpha", "beta"} {
		t.Run(shard, func(t *testing.T) {
			// Act
			plan := PlanBazel(registry, registrypb.Stage_STAGE_FULL, shard, nil)
			// Assert
			if !slices.Contains(plan.Args, "--test_output=errors") {
				t.Fatalf("args %v", plan.Args)
			}
		})
	}
}

func TestSummaryKeepsWhatExplainsAFailure(t *testing.T) {
	// Arrange: the oversized line is longer than any buffer, and everything a reader needs follows it.
	log := []string{
		"INFO: " + strings.Repeat("x", (1<<20)+128),
		"//web:ok_test PASSED in 1.0s",
		"FAIL: //web:broken_test (Exit 1) (see /tmp/test.log)",
		"==================== Test output for //web:broken_test:",
		"    Error: expected 200, got 503",
		"================================================================================",
		"INFO: 2 processes: 2 linux-sandbox.",
		"TIMEOUT: //web:slow_test (see /tmp/slow.log)",
		"//web:slow_test TIMEOUT in 60.0s",
		"ERROR: Build did NOT complete successfully",
	}
	cases := map[string]struct {
		line string
		want bool
	}{
		"the failure after an oversized line": {"FAIL: //web:broken_test (Exit 1)", true},
		"the failing test's own output":       {"    Error: expected 200, got 503", true},
		"the timeout notice":                  {"TIMEOUT: //web:slow_test", true},
		"the timed out target":                {"//web:slow_test TIMEOUT in 60.0s", true},
		"the build error":                     {"ERROR: Build did NOT complete", true},
		"no passing target":                   {"//web:ok_test PASSED", false},
		"no progress note":                    {"INFO: ", false},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			// Act
			got := summaryOf(t, log...)
			// Assert
			if strings.Contains(got, c.line) != c.want {
				t.Fatalf("contains %q: want %v\n%s", c.line, c.want, got)
			}
		})
	}
}

func TestSummaryCutsAnOversizedErrorAtTheLineBound(t *testing.T) {
	// Arrange
	log := []string{"ERROR: " + strings.Repeat("A", maxSummaryLine) + "TAIL", "FAIL: //a:t (Exit 1)"}
	// Act
	got := strings.Split(summaryOf(t, log...), "\n")
	// Assert
	want := []string{"ERROR: " + strings.Repeat("A", maxSummaryLine-len("ERROR: ")), "FAIL: //a:t (Exit 1)", "[Bazel output omitted; rerun the check for the rest]"}
	if !slices.Equal(got, want) {
		t.Fatalf("got %d lines, the first %d bytes long", len(got), len(got[0]))
	}
}

func TestSummaryBoundsTestOutputBeforeLaterFailures(t *testing.T) {
	// Arrange: one noisy test prints far more than the bound, and a second target fails after it.
	saved := maxRetainedLog
	maxRetainedLog = 200
	defer func() { maxRetainedLog = saved }()
	log := []string{"FAIL: //a:noisy (Exit 1)", "==================== Test output for //a:noisy:"}
	for i := range 40 {
		log = append(log, fmt.Sprintf("noisy-line-%02d-%s", i, strings.Repeat("a", 30)))
	}
	log = append(log, "================================================================================", "//a:after TIMEOUT in 5.0s")
	// Act
	got := summaryOf(t, log...)
	// Assert
	if int64(len(got)) > maxRetainedLog || !strings.Contains(got, "//a:after TIMEOUT in 5.0s") {
		t.Fatalf("%d bytes, bound %d:\n%s", len(got), maxRetainedLog, got)
	}
}

func TestSummaryFindsFailuresAfterAnAttachedFooter(t *testing.T) {
	// Arrange: include short, oversized, and buffer-boundary final lines.
	const timeout = "TIMEOUT: //a:after (see /tmp/after.log)"
	want := timeout
	property := func(size uint16) bool {
		log := []string{
			"==================== Test output for //a:noisy:",
			strings.Repeat("x", int(size)+1) + "================================================================================",
			timeout,
		}

		// Act
		got, _, _ := strings.Cut(summaryOf(t, log...), "\n")

		// Assert: the timeout is a priority diagnostic, ahead of the excerpt.
		return got == want
	}
	config := &quick.Config{Rand: rand.New(rand.NewSource(126))}
	if err := quick.Check(property, config); err != nil {
		t.Fatal(err)
	}
	for _, size := range []uint16{0, 65454, 65455, 65534, 65535} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			if !property(size) {
				t.Fatal("later timeout lost its priority")
			}
		})
	}
}

func TestSummaryKeepsPriorityOutputWithinTheByteLimit(t *testing.T) {
	// Arrange
	line := "ERROR: " + strings.Repeat("!", (64<<10)-len("ERROR: "))
	log := slices.Repeat([]string{line}, 17)

	// Act
	got := summaryOf(t, log...)

	// Assert
	want := strings.Repeat(line+"\n", 15) + "[Bazel output omitted; rerun the check for the rest]"
	if got != want {
		t.Fatalf("got %d bytes, want %d with an omission notice", len(got), len(want))
	}
}

func TestSummaryKeepsALaterTestsDiagnosis(t *testing.T) {
	for name, width := range map[string]int{"many lines": 32, "many bytes": 4096} {
		t.Run(name, func(t *testing.T) {
			// Arrange
			log := []string{"==================== Test output for //a:noisy:"}
			log = append(log, slices.Repeat([]string{strings.Repeat("x", width)}, 260)...)
			log = append(log,
				"================================================================================",
				"==================== Test output for //a:after:",
				"ERROR: second assertion failed",
				"================================================================================",
			)

			// Act
			got := strings.Join(Diagnostics("bazel", summaryOf(t, log...), "bazel test", ""), "\n")

			// Assert
			if !strings.Contains(got, "ERROR: second assertion failed") {
				t.Fatal("the first test's excerpt displaced the next diagnosis")
			}
		})
	}
}
