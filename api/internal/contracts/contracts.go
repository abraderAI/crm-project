// Package contracts holds helpers for the Shared Golden Wire Contracts gate.
//
// The canonical wire fixtures live in contracts/golden/*.json at the repo
// root. golden_test.go decodes every fixture strictly into the real Go
// producer structs so the API and its TS consumers (web/, widget/) never drift.
package contracts

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// DecodeStrict decodes raw JSON into dst, rejecting unknown fields and any
// trailing data after the first JSON value.
func DecodeStrict(raw []byte, dst any) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("strict decode: %w", err)
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return errors.New("strict decode: unexpected trailing data after JSON value")
	}
	return nil
}

// SemanticallyEqual reports whether two JSON documents encode the same value,
// ignoring key order and whitespace.
func SemanticallyEqual(a, b []byte) (bool, error) {
	var va, vb any
	if err := json.Unmarshal(a, &va); err != nil {
		return false, fmt.Errorf("decode a: %w", err)
	}
	if err := json.Unmarshal(b, &vb); err != nil {
		return false, fmt.Errorf("decode b: %w", err)
	}
	ca, err := json.Marshal(va)
	if err != nil {
		return false, err
	}
	cb, err := json.Marshal(vb)
	if err != nil {
		return false, err
	}
	return bytes.Equal(ca, cb), nil
}
