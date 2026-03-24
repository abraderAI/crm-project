package metadata_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/abraderAI/crm-project/api/pkg/metadata"
)

// mockStore is an in-memory Store implementation for handler tests.
type mockStore struct {
	data    map[string]string
	missing map[string]bool
}

func newMockStore() *mockStore {
	return &mockStore{
		data:    make(map[string]string),
		missing: make(map[string]bool),
	}
}

func (m *mockStore) LoadMetadata(_ context.Context, id string) (string, error) {
	if m.missing[id] {
		return "", metadata.ErrEntityNotFound
	}
	return m.data[id], nil
}

func (m *mockStore) SetMetadata(_ context.Context, id, merged string) error {
	if m.missing[id] {
		return metadata.ErrEntityNotFound
	}
	m.data[id] = merged
	return nil
}

// withChiParam injects a chi URL parameter into the request context for testing.
func withChiParam(r *http.Request, key, val string) *http.Request {
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add(key, val)
	return r.WithContext(context.WithValue(r.Context(), chi.RouteCtxKey, rctx))
}

// newIDHandler returns a Handler that resolves the entity ID from the "id" chi param.
func newIDHandler(store *mockStore) *metadata.Handler {
	return metadata.NewHandler(store, func(r *http.Request) string {
		return chi.URLParam(r, "id")
	})
}

func TestHandler_Get(t *testing.T) {
	tests := []struct {
		name       string
		id         string
		stored     string
		missing    bool
		wantStatus int
		wantKey    bool
	}{
		{"returns stored metadata", "abc", `{"key":"val"}`, false, http.StatusOK, true},
		{"empty metadata returns empty object", "abc", "", false, http.StatusOK, true},
		{"missing entity returns 404", "abc", "", true, http.StatusNotFound, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := newMockStore()
			if tt.missing {
				store.missing[tt.id] = true
			} else {
				store.data[tt.id] = tt.stored
			}
			h := newIDHandler(store)

			req := withChiParam(httptest.NewRequest("GET", "/", nil), "id", tt.id)
			rr := httptest.NewRecorder()
			h.Get(rr, req)

			assert.Equal(t, tt.wantStatus, rr.Code)
			if tt.wantKey {
				var body map[string]json.RawMessage
				require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &body))
				_, ok := body["metadata"]
				assert.True(t, ok, "response must contain 'metadata' key")
			}
		})
	}
}

func TestHandler_Get_EmptyID(t *testing.T) {
	h := metadata.NewHandler(newMockStore(), func(r *http.Request) string { return "" })
	rr := httptest.NewRecorder()
	h.Get(rr, httptest.NewRequest("GET", "/", nil))
	assert.Equal(t, http.StatusBadRequest, rr.Code)
}

func TestHandler_Patch(t *testing.T) {
	tests := []struct {
		name       string
		id         string
		initial    string
		patch      string
		missing    bool
		wantStatus int
		wantMeta   map[string]any
	}{
		{
			"merges patch into stored",
			"abc", `{"a":1}`, `{"b":2}`,
			false, http.StatusOK,
			map[string]any{"a": float64(1), "b": float64(2)},
		},
		{
			"null removes key",
			"abc", `{"a":1,"b":2}`, `{"a":null}`,
			false, http.StatusOK,
			map[string]any{"b": float64(2)},
		},
		{
			"empty patch is no-op",
			"abc", `{"a":1}`, `{}`,
			false, http.StatusOK,
			map[string]any{"a": float64(1)},
		},
		{
			"non-object body returns 400",
			"abc", `{"a":1}`, `[1,2,3]`,
			false, http.StatusBadRequest, nil,
		},
		{
			"malformed JSON returns 400",
			"abc", `{"a":1}`, `{bad json`,
			false, http.StatusBadRequest, nil,
		},
		{
			"missing entity returns 404",
			"abc", "", `{"x":1}`,
			true, http.StatusNotFound, nil,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := newMockStore()
			if tt.missing {
				store.missing[tt.id] = true
			} else {
				store.data[tt.id] = tt.initial
			}
			h := newIDHandler(store)

			req := withChiParam(
				httptest.NewRequest("PATCH", "/", bytes.NewBufferString(tt.patch)),
				"id", tt.id,
			)
			rr := httptest.NewRecorder()
			h.Patch(rr, req)

			assert.Equal(t, tt.wantStatus, rr.Code)
			if tt.wantMeta != nil {
				var body map[string]json.RawMessage
				require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &body))
				var meta map[string]any
				require.NoError(t, json.Unmarshal(body["metadata"], &meta))
				assert.Equal(t, tt.wantMeta, meta)
			}
		})
	}
}

func TestHandler_Patch_EmptyID(t *testing.T) {
	h := metadata.NewHandler(newMockStore(), func(r *http.Request) string { return "" })
	rr := httptest.NewRecorder()
	h.Patch(rr, httptest.NewRequest("PATCH", "/", bytes.NewBufferString(`{}`)))
	assert.Equal(t, http.StatusBadRequest, rr.Code)
}

// errStore is a Store that always returns an internal error.
type errStore struct{}

func (e *errStore) LoadMetadata(_ context.Context, _ string) (string, error) {
	return "", fmt.Errorf("db connection lost")
}
func (e *errStore) SetMetadata(_ context.Context, _, _ string) error {
	return fmt.Errorf("db connection lost")
}

func TestHandler_Get_InternalError(t *testing.T) {
	h := metadata.NewHandler(&errStore{}, func(r *http.Request) string { return "entity-1" })
	rr := httptest.NewRecorder()
	h.Get(rr, httptest.NewRequest("GET", "/", nil))
	assert.Equal(t, http.StatusInternalServerError, rr.Code)
}

func TestHandler_Patch_InternalError_OnLoad(t *testing.T) {
	h := metadata.NewHandler(&errStore{}, func(r *http.Request) string { return "entity-1" })
	rr := httptest.NewRecorder()
	h.Patch(rr, httptest.NewRequest("PATCH", "/", bytes.NewBufferString(`{"k":1}`)))
	assert.Equal(t, http.StatusInternalServerError, rr.Code)
}

// setErrStore loads OK but errors on SetMetadata.
type setErrStore struct{ base string }

func (s *setErrStore) LoadMetadata(_ context.Context, _ string) (string, error) {
	return s.base, nil
}
func (s *setErrStore) SetMetadata(_ context.Context, _, _ string) error {
	return fmt.Errorf("write failed")
}

func TestHandler_Patch_InternalError_OnSet(t *testing.T) {
	h := metadata.NewHandler(&setErrStore{base: `{}`}, func(r *http.Request) string { return "entity-1" })
	rr := httptest.NewRecorder()
	h.Patch(rr, httptest.NewRequest("PATCH", "/", bytes.NewBufferString(`{"k":1}`)))
	assert.Equal(t, http.StatusInternalServerError, rr.Code)
}
