// Package metadata provides JSON metadata deep-merge, parsing, and HTTP handler helpers.
package metadata

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	apierrors "github.com/abraderAI/crm-project/api/pkg/errors"
	"github.com/abraderAI/crm-project/api/pkg/response"
)

// ErrEntityNotFound is returned by Store implementations when the referenced entity does not exist.
var ErrEntityNotFound = errors.New("entity not found")

// Store is implemented by each entity's repository to back the shared metadata handler.
// Each SOSBTM level (org, space, board, thread, message) provides its own Store.
type Store interface {
	// LoadMetadata returns the current JSON metadata string for the entity identified by id.
	// Returns an empty string when the entity exists but has no metadata set.
	// Returns ErrEntityNotFound (or a wrapped variant) when the entity does not exist.
	LoadMetadata(ctx context.Context, id string) (string, error)

	// SetMetadata persists merged as the entity's new metadata string.
	// Returns ErrEntityNotFound (or a wrapped variant) when the entity does not exist.
	SetMetadata(ctx context.Context, id, merged string) error
}

// Handler serves GET and PATCH HTTP endpoints for a metadata sub-resource.
// A single Handler instance is shared across all SOSBTM hierarchy levels via
// per-entity Store and resolveID implementations.
type Handler struct {
	store     Store
	resolveID func(r *http.Request) string
}

// NewHandler creates a metadata Handler backed by store.
// resolveID extracts the entity identifier from an incoming HTTP request
// (e.g. from chi URL parameters). It should return an empty string when no
// identifier is present; the handler will respond with 400 in that case.
func NewHandler(store Store, resolveID func(r *http.Request) string) *Handler {
	return &Handler{store: store, resolveID: resolveID}
}

// Get handles GET /…/metadata, returning {"metadata": {…}} with the entity's current metadata.
func (h *Handler) Get(w http.ResponseWriter, r *http.Request) {
	id := h.resolveID(r)
	if id == "" {
		apierrors.BadRequest(w, "missing entity identifier")
		return
	}

	raw, err := h.store.LoadMetadata(r.Context(), id)
	if err != nil {
		if errors.Is(err, ErrEntityNotFound) {
			apierrors.NotFound(w, "entity not found")
			return
		}
		apierrors.InternalError(w, "failed to load metadata")
		return
	}
	if raw == "" {
		raw = "{}"
	}

	response.JSON(w, http.StatusOK, map[string]json.RawMessage{
		"metadata": json.RawMessage(raw),
	})
}

// Patch handles PATCH /…/metadata, deep-merging the request body into the current metadata.
// The body must be a JSON object; null values delete keys, {} is a no-op.
// Returns {"metadata": {…}} with the updated state on success.
func (h *Handler) Patch(w http.ResponseWriter, r *http.Request) {
	id := h.resolveID(r)
	if id == "" {
		apierrors.BadRequest(w, "missing entity identifier")
		return
	}

	var patch json.RawMessage
	if err := json.NewDecoder(r.Body).Decode(&patch); err != nil {
		apierrors.BadRequest(w, "invalid JSON body")
		return
	}
	if err := Validate(string(patch)); err != nil {
		apierrors.ValidationError(w, fmt.Sprintf("body must be a JSON object: %s", err), nil)
		return
	}

	current, err := h.store.LoadMetadata(r.Context(), id)
	if err != nil {
		if errors.Is(err, ErrEntityNotFound) {
			apierrors.NotFound(w, "entity not found")
			return
		}
		apierrors.InternalError(w, "failed to load metadata")
		return
	}
	if current == "" {
		current = "{}"
	}

	merged, err := DeepMerge(current, string(patch))
	if err != nil {
		apierrors.ValidationError(w, "metadata merge failed: "+err.Error(), nil)
		return
	}

	if err := h.store.SetMetadata(r.Context(), id, merged); err != nil {
		if errors.Is(err, ErrEntityNotFound) {
			apierrors.NotFound(w, "entity not found")
			return
		}
		apierrors.InternalError(w, "failed to update metadata")
		return
	}

	response.JSON(w, http.StatusOK, map[string]json.RawMessage{
		"metadata": json.RawMessage(merged),
	})
}
