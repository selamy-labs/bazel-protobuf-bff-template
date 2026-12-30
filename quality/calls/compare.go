package calls

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

// Compare judges a tree's policy file against the one at its base commit: 0 passes and 1 is weaker. A base
// without the file is where the check arrives, so its first list is accepted.
func Compare(root, base, path string, stdout io.Writer) (int, error) {
	data, err := os.ReadFile(filepath.Join(root, path))
	if err != nil {
		return 0, err
	}
	proposal, err := ParsePolicy(data)
	if err != nil {
		return 0, err
	}
	listed, err := git(root, "ls-tree", "--name-only", "--full-tree", base, "--", path)
	if err != nil {
		return 0, err
	}
	if len(bytes.TrimSpace(listed)) == 0 {
		_, _ = fmt.Fprintf(stdout, "measurement: calls policy: the base %s holds no %s; compared nothing\n", base, path)
		return 0, nil
	}
	old, err := git(root, "cat-file", "blob", base+":"+path)
	if err != nil {
		return 0, err
	}
	accepted, err := ParsePolicy(old)
	if err != nil {
		return 0, fmt.Errorf("base: %w", err)
	}
	problems := Weakened(accepted, proposal)
	for _, problem := range problems {
		_, _ = fmt.Fprintf(stdout, "calls policy: %s\n", problem)
	}
	_, _ = fmt.Fprintf(stdout, "measurement: calls policy: %d known, %d at the base; %d problems\n", len(proposal.Known), len(accepted.Known), len(problems))
	if len(problems) > 0 {
		return 1, nil
	}
	return 0, nil
}

func git(root string, args ...string) ([]byte, error) {
	command := exec.Command("git", append([]string{"-C", root}, args...)...)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	out, err := command.Output()
	if err != nil {
		return nil, fmt.Errorf("git %s: %w: %s", args[0], err, bytes.TrimSpace(stderr.Bytes()))
	}
	return out, nil
}
