package contracts_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"

	"github.com/abraderAI/crm-project/api/internal/channel/chat"
	"github.com/abraderAI/crm-project/api/internal/contracts"
	"github.com/abraderAI/crm-project/api/internal/websocket"
	apierrors "github.com/abraderAI/crm-project/api/pkg/errors"
	"github.com/abraderAI/crm-project/api/pkg/response"
)

type goldenEnvelope struct {
	Contract string       `json:"contract"`
	Version  int          `json:"version"`
	Cases    []goldenCase `json:"cases"`
}

type goldenCase struct {
	Name    string          `json:"name"`
	Payload json.RawMessage `json:"payload"`
}

func repoGoldenDir(t *testing.T) string {
	t.Helper()
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to resolve caller path")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", "contracts", "golden"))
}

// roundTrip strictly decodes raw into dst, re-encodes it with the producer's
// real json tags, and requires the result to equal the fixture. This catches
// renamed/removed fields (strict decode) and omitempty drift (re-encode).
func roundTrip(raw []byte, dst any) error {
	if err := contracts.DecodeStrict(raw, dst); err != nil {
		return err
	}
	out, err := json.Marshal(dst)
	if err != nil {
		return fmt.Errorf("re-encode: %w", err)
	}
	eq, err := contracts.SemanticallyEqual(raw, out)
	if err != nil {
		return err
	}
	if !eq {
		return fmt.Errorf("round-trip drift:\n fixture: %s\nproducer: %s", raw, out)
	}
	return nil
}

func validateProblemDetail(raw []byte) error {
	var p apierrors.ProblemDetail
	if err := roundTrip(raw, &p); err != nil {
		return err
	}
	if p.Type == "" || p.Title == "" || p.Status < 400 || p.Status > 599 {
		return fmt.Errorf("invalid ProblemDetail invariants: %+v", p)
	}
	for i, fe := range p.Errors {
		if strings.TrimSpace(fe.Field) == "" || strings.TrimSpace(fe.Message) == "" {
			return fmt.Errorf("errors[%d] must have non-empty field and message, got %+v", i, fe)
		}
	}
	return nil
}

func validateListResponse(raw []byte) error {
	var lr response.ListResponse
	if err := roundTrip(raw, &lr); err != nil {
		return err
	}
	if _, ok := lr.Data.([]any); !ok {
		return fmt.Errorf("data must be a JSON array, got %T", lr.Data)
	}
	if lr.PageInfo == nil {
		return fmt.Errorf("page_info must be present")
	}
	if lr.PageInfo.HasMore != (lr.PageInfo.NextCursor != "") {
		return fmt.Errorf("next_cursor must be set iff has_more: %+v", *lr.PageInfo)
	}
	return nil
}

func validateChatSession(raw []byte) error {
	var out chat.CreateSessionOutput
	if err := roundTrip(raw, &out); err != nil {
		return err
	}
	if out.Token == "" || out.SessionID == "" || out.VisitorID == "" || out.ExpiresAt <= 0 {
		return fmt.Errorf("invalid CreateSessionOutput invariants: %+v", out)
	}
	return nil
}

func validateChatMessageResponse(raw []byte) error {
	var out chat.ChatMessageResponse
	if err := roundTrip(raw, &out); err != nil {
		return err
	}
	switch out.Type {
	case "ai_response":
		if out.MessageID == "" {
			return fmt.Errorf("ai_response must carry message_id")
		}
	case "escalation":
	default:
		return fmt.Errorf("unknown ChatMessageResponse type %q", out.Type)
	}
	if out.Message == "" {
		return fmt.Errorf("message must be non-empty")
	}
	return nil
}

func validateWSChatFrame(raw []byte) error {
	var msg websocket.BroadcastMessage
	if err := roundTrip(raw, &msg); err != nil {
		return err
	}
	if _, ok := msg.Payload.(map[string]any); !ok {
		return fmt.Errorf("payload must be a JSON object, got %T", msg.Payload)
	}
	switch msg.Type {
	case "chat.message":
		if !strings.HasPrefix(msg.Channel, "chat:") {
			return fmt.Errorf("chat.message must use chat:<session_id> channel, got %q", msg.Channel)
		}
	case "chat.escalated":
		if !strings.HasPrefix(msg.Channel, "escalation:") {
			return fmt.Errorf("chat.escalated must use escalation:<org_id> channel, got %q", msg.Channel)
		}
	default:
		return fmt.Errorf("unknown chat frame type %q", msg.Type)
	}
	return nil
}

var validators = map[string]func([]byte) error{
	"rfc7807.problem-details": validateProblemDetail,
	"api.list-response":       validateListResponse,
	"chat.session":            validateChatSession,
	"chat.message-response":   validateChatMessageResponse,
	"ws.chat-frame":           validateWSChatFrame,
}

func loadGolden(t *testing.T) map[string]goldenEnvelope {
	t.Helper()
	dir := repoGoldenDir(t)
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read golden contracts dir %s: %v", dir, err)
	}
	out := map[string]goldenEnvelope{}
	for _, entry := range entries {
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		var env goldenEnvelope
		if err := contracts.DecodeStrict(raw, &env); err != nil {
			t.Fatalf("%s: %v", entry.Name(), err)
		}
		if _, dup := out[env.Contract]; dup {
			t.Fatalf("%s: duplicate contract %q", entry.Name(), env.Contract)
		}
		out[env.Contract] = env
	}
	if len(out) == 0 {
		t.Fatalf("fail-closed: no golden contracts found in %s", dir)
	}
	return out
}

func TestGoldenWireContracts(t *testing.T) {
	golden := loadGolden(t)

	var got, want []string
	for name := range golden {
		got = append(got, name)
	}
	for name := range validators {
		want = append(want, name)
	}
	sort.Strings(got)
	sort.Strings(want)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("golden contracts %v must match Go validators %v", got, want)
	}

	for name, env := range golden {
		if env.Version < 1 {
			t.Fatalf("%s: expected version >= 1, got %d", name, env.Version)
		}
		if len(env.Cases) == 0 {
			t.Fatalf("%s: expected non-empty cases", name)
		}
		validate := validators[name]
		seen := map[string]bool{}
		for _, tc := range env.Cases {
			if strings.TrimSpace(tc.Name) == "" || seen[tc.Name] {
				t.Fatalf("%s: case names must be non-empty and unique, got %q", name, tc.Name)
			}
			seen[tc.Name] = true
			t.Run(name+"/"+tc.Name, func(t *testing.T) {
				if err := validate(tc.Payload); err != nil {
					t.Fatalf("%v\npayload: %s", err, tc.Payload)
				}
			})
		}
	}
}

// TestGoldenProblemDetailsMatchProducerHelpers renders the real apierrors
// helpers and requires their bodies to equal the golden fixtures byte-for-value.
func TestGoldenProblemDetailsMatchProducerHelpers(t *testing.T) {
	env := loadGolden(t)["rfc7807.problem-details"]
	cases := map[string]json.RawMessage{}
	for _, c := range env.Cases {
		cases[c.Name] = c.Payload
	}

	producers := map[string]func(http.ResponseWriter){
		"not-found": func(w http.ResponseWriter) { apierrors.NotFound(w, "board not found") },
		"unauthorized-detail-omitted": func(w http.ResponseWriter) {
			apierrors.Unauthorized(w, "")
		},
		"validation-error-with-field-errors": func(w http.ResponseWriter) {
			apierrors.ValidationError(w, "anon_session_id is required", []apierrors.FieldError{
				{Field: "anon_session_id", Message: "must not be empty"},
			})
		},
	}
	for name, produce := range producers {
		t.Run(name, func(t *testing.T) {
			fixture, ok := cases[name]
			if !ok {
				t.Fatalf("golden case %q missing from problem-details.json", name)
			}
			rec := httptest.NewRecorder()
			produce(rec)
			if ct := rec.Header().Get("Content-Type"); ct != "application/problem+json" {
				t.Fatalf("Content-Type = %q, want application/problem+json", ct)
			}
			eq, err := contracts.SemanticallyEqual(fixture, rec.Body.Bytes())
			if err != nil {
				t.Fatal(err)
			}
			if !eq {
				t.Fatalf("producer drift:\n fixture: %s\nproducer: %s", fixture, rec.Body.Bytes())
			}
		})
	}
}

// TestDecodeStrictFailsClosed proves the strict decoder rejects drift.
func TestDecodeStrictFailsClosed(t *testing.T) {
	var p apierrors.ProblemDetail
	if err := contracts.DecodeStrict([]byte(`{"type":"x","title":"y","status":400,"code":"z"}`), &p); err == nil {
		t.Fatal("expected unknown field 'code' to be rejected")
	}
	if err := contracts.DecodeStrict([]byte(`{"type":"x","title":"y","status":400} {}`), &p); err == nil {
		t.Fatal("expected trailing data to be rejected")
	}
	if err := contracts.DecodeStrict([]byte(`{bad`), &p); err == nil {
		t.Fatal("expected malformed JSON to be rejected")
	}
	var out chat.CreateSessionOutput
	if err := roundTrip([]byte(`{"token":"t","session_id":"s","visitor_id":"v","expires_at":1,"returning":false,"greeting":""}`), &out); err == nil {
		t.Fatal("expected omitempty round-trip drift (greeting:\"\") to be rejected")
	}
	if err := validateChatMessageResponse([]byte(`{"type":"other","message":"m"}`)); err == nil {
		t.Fatal("expected unknown ChatMessageResponse type to be rejected")
	}
	if err := validateListResponse([]byte(`{"data":null,"page_info":{"has_more":false}}`)); err == nil {
		t.Fatal("expected null data to be rejected")
	}
	if err := validateWSChatFrame([]byte(`{"type":"chat.message","channel":"thread:1","payload":{}}`)); err == nil {
		t.Fatal("expected wrong channel prefix to be rejected")
	}
	if ok, err := contracts.SemanticallyEqual([]byte(`{`), []byte(`{}`)); err == nil || ok {
		t.Fatal("expected malformed JSON comparison to error")
	}
}
