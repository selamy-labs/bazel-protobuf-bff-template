package calls

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"time"
)

// Gap is one way a call fails the rule.
type Gap string

// The gaps. A call can have more than one.
const (
	NotServed Gap = "not-served"
	NotUsed   Gap = "not-used"
	// Unjudged means the server's answer proved neither.
	Unjudged Gap = "unjudged"
)

// Key names one gap of one call.
type Key struct {
	Call string `json:"call"`
	Gap  Gap    `json:"gap"`
}

// Exception allows one gap for a stated reason, until the end of a day (UTC).
type Exception struct {
	Key
	Issue string `json:"issue"`
	Until string `json:"until"`
}

func (e Exception) expired(now time.Time) bool { return now.UTC().Format(time.DateOnly) > e.Until }

// Policy is a host's file.
type Policy struct {
	// Required is the switch. While false, the check reports and does not fail.
	Required bool `json:"required"`
	// Known holds the gaps that were there when the check arrived. It may only shrink.
	Known      []Key       `json:"known"`
	Exceptions []Exception `json:"exceptions"`
}

var issuePattern = regexp.MustCompile(`^([A-Za-z0-9_.-]+/)?([A-Za-z0-9_.-]+)?#[1-9][0-9]*$`)

// ParsePolicy reads a policy and refuses one it does not fully understand.
func ParsePolicy(data []byte) (Policy, error) {
	var policy *Policy
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&policy); err != nil {
		return Policy{}, fmt.Errorf("policy: %w", err)
	}
	if policy == nil {
		return Policy{}, errors.New("policy: expected a JSON object")
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return Policy{}, errors.New("policy: text after the policy")
	}
	seen := map[Key]bool{}
	for _, key := range policy.keys() {
		if !slices.Contains([]Gap{NotServed, NotUsed, Unjudged}, key.Gap) {
			return Policy{}, fmt.Errorf("policy: %s: unknown gap %q", key.Call, key.Gap)
		}
		if seen[key] {
			return Policy{}, fmt.Errorf("policy: %s %s is listed twice", key.Call, key.Gap)
		}
		seen[key] = true
	}
	for _, exception := range policy.Exceptions {
		if !issuePattern.MatchString(exception.Issue) {
			return Policy{}, fmt.Errorf("policy: %s: an exception needs an issue such as #12, not %q", exception.Call, exception.Issue)
		}
		if _, err := time.Parse(time.DateOnly, exception.Until); err != nil {
			return Policy{}, fmt.Errorf("policy: %s: an exception needs an end date such as 2030-01-31, not %q", exception.Call, exception.Until)
		}
	}
	return *policy, nil
}

func (p Policy) keys() []Key {
	keys := slices.Clone(p.Known)
	for _, exception := range p.Exceptions {
		keys = append(keys, exception.Key)
	}
	return keys
}

// Weakened says how a policy is weaker than its base's: a known gap was added, or the switch was turned off.
func Weakened(base, proposal Policy) []string {
	var problems []string
	if base.Required && !proposal.Required {
		problems = append(problems, "required went from true to false")
	}
	for _, key := range proposal.Known {
		if !slices.Contains(base.Known, key) {
			problems = append(problems, fmt.Sprintf("%s %s was added to known, which may only shrink; serve it, use it, remove it, or add an exception", key.Call, key.Gap))
		}
	}
	return problems
}
