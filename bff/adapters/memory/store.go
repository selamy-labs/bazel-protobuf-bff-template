// Package memory is an in-memory ports.Store. Data does not survive a restart.
package memory

import (
	"context"
	"sync"

	"example.com/bfftemplate/bff/ports"
)

type key struct{ owner, id string }

// Store keeps notes in a map keyed by owner and ID, so one owner cannot reach another's note.
type Store struct {
	mu    sync.RWMutex
	notes map[key]ports.Note
	limit int
}

// New returns an empty store that holds at most limit notes, so the example server cannot grow without
// bound. The limit is the composition's to declare (spec 011 FR-016): this package carries no default, and a
// limit below one refuses every put as unavailable rather than silently choosing a size.
func New(limit int) *Store { return &Store{notes: make(map[key]ports.Note), limit: limit} }

// Put stores a note, and reports ports.ErrUnavailable once the store is full.
func (s *Store) Put(ctx context.Context, note ports.Note) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.notes) >= s.limit {
		return ports.ErrUnavailable
	}
	s.notes[key{note.Owner, note.ID}] = note
	return nil
}

// PutIfAbsent stores note only when no note exists for (note.Owner, note.ID).
func (s *Store) PutIfAbsent(ctx context.Context, note ports.Note) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	k := key{note.Owner, note.ID}
	if _, exists := s.notes[k]; exists {
		return ports.ErrAlreadyExists
	}
	if len(s.notes) >= s.limit {
		return ports.ErrUnavailable
	}
	s.notes[k] = note
	return nil
}

// Get returns the owner's note, or ports.ErrNotFound.
func (s *Store) Get(ctx context.Context, owner, id string) (ports.Note, error) {
	if err := ctx.Err(); err != nil {
		return ports.Note{}, err
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	note, ok := s.notes[key{owner, id}]
	if !ok {
		return ports.Note{}, ports.ErrNotFound
	}
	return note, nil
}
