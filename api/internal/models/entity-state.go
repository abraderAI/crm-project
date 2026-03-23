package models

// EntityState stores a named boolean state (e.g. "pinned", "locked", "hidden")
// for any SOSBTM entity. This table provides a generic mechanism for pin/lock/hide
// across all hierarchy levels without requiring boolean columns on every model.
//
// For Thread and Board, the entity_states table coexists with the legacy boolean
// columns (is_pinned, is_locked, is_hidden); writes to entity_states are the
// canonical path and boolean columns are kept for backwards compatibility.
type EntityState struct {
	// EntityType is the SOSBTM level ("org", "space", "board", "thread", "message").
	EntityType string `gorm:"type:text;not null;uniqueIndex:idx_estate" json:"entity_type"`
	// EntityID is the UUID of the entity.
	EntityID string `gorm:"type:text;not null;uniqueIndex:idx_estate" json:"entity_id"`
	// StateKey is the state name ("pinned", "locked", "hidden").
	StateKey string `gorm:"type:text;not null;uniqueIndex:idx_estate" json:"state_key"`
	// StateValue is the current boolean value of the state.
	StateValue bool `gorm:"not null;default:false" json:"state_value"`
	// SetBy records the user ID who last changed this state.
	SetBy string `gorm:"type:text" json:"set_by,omitempty"`
}

// TableName overrides the default GORM table name.
func (EntityState) TableName() string {
	return "entity_states"
}

// ValidEntityStates returns the allowed state keys.
func ValidEntityStates() []string {
	return []string{"pinned", "locked", "hidden"}
}
