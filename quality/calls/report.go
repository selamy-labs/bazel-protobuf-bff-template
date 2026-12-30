package calls

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Input is what a host gives the check.
type Input struct {
	// Handler is the server's whole handler, composed as production composes it over test doubles.
	Handler http.Handler
	// Header is sent with every probe. It carries a credential the handler accepts.
	Header http.Header
	// Contract is a serialized FileDescriptorSet, from the contract_descriptor rule.
	Contract []byte
	// Used is what used.mjs printed.
	Used []byte
	// Policy is the host's policy file.
	Policy []byte
	// Now decides which exceptions have ended.
	Now time.Time
	// Patience is how long one call may take. Zero means five seconds.
	Patience time.Duration
}

// Report is the outcome.
type Report struct {
	Calls    int
	Required bool
	// Problems fail a required check. Allowed holds the gaps the policy accepts today.
	Problems, Allowed []string
}

// Failed says whether the host's test must fail.
func (r Report) Failed() bool { return r.Required && len(r.Problems) > 0 }

func (r Report) String() string {
	var text strings.Builder
	for _, problem := range r.Problems {
		fmt.Fprintf(&text, "calls: %s\n", problem)
	}
	for _, allowed := range r.Allowed {
		fmt.Fprintf(&text, "calls: allowed: %s\n", allowed)
	}
	mode := "report only"
	if r.Required {
		mode = "required"
	}
	fmt.Fprintf(&text, "measurement: calls %d in the contract; %d problems, %d allowed (%s)\n", r.Calls, len(r.Problems), len(r.Allowed), mode)
	return text.String()
}

// Check judges a host. An error means nothing could be judged, and fails a host in either mode.
func Check(input Input) (Report, error) {
	contract, err := ParseContract(input.Contract)
	if err != nil {
		return Report{}, err
	}
	used, err := ParseUsed(input.Used)
	if err != nil {
		return Report{}, err
	}
	policy, err := ParsePolicy(input.Policy)
	if err != nil {
		return Report{}, err
	}
	for procedure := range used {
		if !slices.ContainsFunc(contract, func(call Call) bool { return call.Procedure == procedure }) {
			return Report{}, fmt.Errorf("the client uses %s, which the contract does not hold; the two were built from different schemas", procedure)
		}
	}
	patience := input.Patience
	if patience == 0 {
		patience = 5 * time.Second
	}
	return judge(contract, Probe(input.Handler, contract, input.Header, patience), used, policy, input.Now), nil
}

func judge(contract []Call, answers map[string]Answer, used map[string][]string, policy Policy, now time.Time) Report {
	report := Report{Calls: len(contract), Required: policy.Required}
	open := map[Key]bool{}
	for _, call := range contract {
		var problems, allowed []string
		for _, found := range gaps(answers[call.Procedure], used[call.Procedure]) {
			key := Key{Call: call.Procedure, Gap: found.gap}
			open[key] = true
			if note, ok := policy.allows(key, now); ok {
				allowed = append(allowed, found.text+note)
			} else {
				problems = append(problems, found.text+note)
			}
		}
		if len(problems) > 0 {
			report.Problems = append(report.Problems, call.Procedure+": "+strings.Join(problems, ", "))
		}
		if len(allowed) > 0 {
			report.Allowed = append(report.Allowed, call.Procedure+": "+strings.Join(allowed, ", "))
		}
	}
	for _, key := range policy.keys() {
		if !open[key] {
			report.Problems = append(report.Problems, fmt.Sprintf("%s: the policy lists %s, which is no longer so; remove the entry", key.Call, key.Gap))
		}
	}
	return report
}

type finding struct {
	gap  Gap
	text string
}

func gaps(answer Answer, uses []string) []finding {
	var found []finding
	switch {
	case answer.Unjudged:
		found = append(found, finding{Unjudged, "cannot tell whether it is served (" + answer.Detail + ")"})
	case !answer.Served:
		found = append(found, finding{NotServed, "not served (" + answer.Detail + ")"})
	}
	if len(uses) == 0 {
		found = append(found, finding{NotUsed, "not used"})
	}
	return found
}

// allows says whether the policy accepts a gap today, and why.
func (p Policy) allows(key Key, now time.Time) (string, bool) {
	if slices.Contains(p.Known, key) {
		return " [known]", true
	}
	for _, exception := range p.Exceptions {
		if exception.Key != key {
			continue
		}
		if exception.expired(now) {
			return fmt.Sprintf(" [the exception for %s ended on %s]", exception.Issue, exception.Until), false
		}
		return fmt.Sprintf(" [%s, until %s]", exception.Issue, exception.Until), true
	}
	return "", false
}
