// Package app holds the use cases. It knows nothing about transport or generated code.
package app

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"regexp"
	"strings"
	"time"

	"example.com/bfftemplate/bff/ports"
)

const namePrefix = "notes/"

var idPattern = regexp.MustCompile(`\A[a-z0-9-]{1,64}\z`)

// ErrRequestIDConflict means a caller reused a request_id with a different note payload.
var ErrRequestIDConflict = errors.New("request_id already used with a different payload")

// Notes is the notes use cases.
type Notes struct {
	store ports.Store
	now   func() time.Time
}

// New returns the use cases over a store.
func New(store ports.Store) *Notes { return &Notes{store: store, now: time.Now} }

// Create stores a note for owner. The caller has validated title, body, and requestID.
func (n *Notes) Create(ctx context.Context, owner, title, body, requestID string) (ports.Note, error) {
	trimmedTitle := strings.TrimSpace(title)
	if requestID != "" {
		return n.createIdempotent(ctx, owner, trimmedTitle, body, requestID)
	}
	note := ports.Note{
		Owner:      owner,
		ID:         newID(),
		Title:      trimmedTitle,
		Body:       body,
		CreateTime: n.now().UTC(),
	}
	if err := n.store.Put(ctx, note); err != nil {
		return ports.Note{}, err
	}
	return note, nil
}

func (n *Notes) createIdempotent(ctx context.Context, owner, title, body, requestID string) (ports.Note, error) {
	note := ports.Note{
		Owner:      owner,
		ID:         idempotentID(owner, requestID),
		Title:      title,
		Body:       body,
		CreateTime: n.now().UTC(),
	}
	err := n.store.PutIfAbsent(ctx, note)
	if err == nil {
		return note, nil
	}
	if !errors.Is(err, ports.ErrAlreadyExists) {
		return ports.Note{}, err
	}
	existing, err := n.store.Get(ctx, owner, note.ID)
	if err != nil {
		return ports.Note{}, err
	}
	if existing.Title != title || existing.Body != body {
		return ports.Note{}, ErrRequestIDConflict
	}
	return existing, nil
}

// Get reads owner's note by resource name. A name that cannot exist is not found.
func (n *Notes) Get(ctx context.Context, owner, name string) (ports.Note, error) {
	id, ok := ParseName(name)
	if !ok {
		return ports.Note{}, ports.ErrNotFound
	}
	return n.store.Get(ctx, owner, id)
}

// Name returns a note's resource name.
func Name(id string) string { return namePrefix + id }

// ParseName returns the ID in a resource name.
func ParseName(name string) (string, bool) {
	id, found := strings.CutPrefix(name, namePrefix)
	if !found || !idPattern.MatchString(id) {
		return "", false
	}
	return id, true
}

func newID() string {
	var raw [16]byte
	_, _ = rand.Read(raw[:]) // crypto/rand.Read never returns an error.
	return hex.EncodeToString(raw[:])
}

func idempotentID(owner, requestID string) string {
	h := sha256.New()
	var length [8]byte
	binary.BigEndian.PutUint64(length[:], uint64(len(owner)))
	_, _ = h.Write(length[:])
	_, _ = h.Write([]byte(owner))
	binary.BigEndian.PutUint64(length[:], uint64(len(requestID)))
	_, _ = h.Write(length[:])
	_, _ = h.Write([]byte(requestID))
	return "id-" + hex.EncodeToString(h.Sum(nil)[:24])
}
