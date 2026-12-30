// Package calls judges whether every call in a contract is served by the real server and used by the
// production web client. The contract is the built descriptor set, never matched text.
package calls

import (
	"errors"
	"fmt"
	"slices"
	"strings"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/descriptorpb"
)

// Call is one method of the contract.
type Call struct {
	// Procedure is the call's path, `/package.Service/Method`.
	Procedure string
	Streaming bool
}

// ParseContract lists every call in a serialized FileDescriptorSet, sorted. A set without a call is an error:
// a check over nothing proves nothing.
func ParseContract(data []byte) ([]Call, error) {
	var set descriptorpb.FileDescriptorSet
	if err := proto.Unmarshal(data, &set); err != nil {
		return nil, fmt.Errorf("contract: %w", err)
	}
	var calls []Call
	for _, file := range set.GetFile() {
		for _, service := range file.GetService() {
			name := strings.TrimPrefix(file.GetPackage()+"."+service.GetName(), ".")
			for _, method := range service.GetMethod() {
				calls = append(calls, Call{
					Procedure: "/" + name + "/" + method.GetName(),
					Streaming: method.GetClientStreaming() || method.GetServerStreaming(),
				})
			}
		}
	}
	if len(calls) == 0 {
		return nil, errors.New("contract: the descriptor set holds no call")
	}
	slices.SortFunc(calls, func(a, b Call) int { return strings.Compare(a.Procedure, b.Procedure) })
	return calls, nil
}

// ParseUsed reads what used.mjs printed: a call, a tab and where it is used, one use to a line.
func ParseUsed(data []byte) (map[string][]string, error) {
	used := map[string][]string{}
	for number, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if line == "" {
			continue
		}
		procedure, place, ok := strings.Cut(line, "\t")
		if !ok || !strings.HasPrefix(procedure, "/") || place == "" {
			return nil, fmt.Errorf("used calls: line %d is not a call, a tab and a place: %q", number+1, line)
		}
		used[procedure] = append(used[procedure], place)
	}
	return used, nil
}
