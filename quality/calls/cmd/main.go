// Command calls compares a calls policy with the one at a base commit, so its list of known gaps only shrinks.
//
//	calls <repository root> <base commit> <policy path>
//
// Exit 0 passes, 1 is a finding, and 2 means nothing could be judged.
package main

import (
	"fmt"
	"os"

	"github.com/selamy-labs/bazel-protobuf-bff-template/quality/calls"
)

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: calls <repository root> <base commit> <policy path>")
		os.Exit(2)
	}
	code, err := calls.Compare(os.Args[1], os.Args[2], os.Args[3], os.Stdout)
	if err != nil {
		fmt.Fprintln(os.Stderr, "calls:", err)
		code = 2
	}
	os.Exit(code)
}
