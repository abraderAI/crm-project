package models

// FlagStatus represents the current state of a moderation flag.
type FlagStatus string

const (
	FlagStatusOpen      FlagStatus = "open"
	FlagStatusResolved  FlagStatus = "resolved"
	FlagStatusDismissed FlagStatus = "dismissed"
)

// IsValid checks if the flag status is a recognized value.
func (f FlagStatus) IsValid() bool {
	switch f {
	case FlagStatusOpen, FlagStatusResolved, FlagStatusDismissed:
		return true
	}
	return false
}

// Flag represents a user-submitted moderation flag on any SOSBTM entity.
// Currently supports "thread" and "message" entity types.
type Flag struct {
	BaseModel
	// EntityType identifies the flagged entity ("thread" or "message").
	EntityType string     `gorm:"type:text;not null;index" json:"entity_type"`
	// EntityID is the UUID of the flagged entity.
	EntityID   string     `gorm:"type:text;not null;index" json:"entity_id"`
	UserID     string     `gorm:"type:text;not null;index" json:"user_id"`
	Reason     string     `gorm:"type:text;not null" json:"reason"`
	Status     FlagStatus `gorm:"type:text;not null;default:'open'" json:"status"`
	ResolvedBy string     `gorm:"type:text" json:"resolved_by,omitempty"`
}
