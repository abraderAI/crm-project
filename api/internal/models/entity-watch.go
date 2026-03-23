package models

// EntityWatch stores a user's subscription to events on a specific SOSBTM entity.
// When a user watches an entity, they receive notifications for the specified event types.
type EntityWatch struct {
	BaseModel
	// UserID is the subscriber.
	UserID string `gorm:"type:text;not null;uniqueIndex:idx_ewatch" json:"user_id"`
	// EntityType is the SOSBTM level ("org", "space", "board", "thread").
	EntityType string `gorm:"type:text;not null;uniqueIndex:idx_ewatch" json:"entity_type"`
	// EntityID is the UUID of the watched entity.
	EntityID string `gorm:"type:text;not null;uniqueIndex:idx_ewatch" json:"entity_id"`
	// EventTypes is a JSON array of event type strings the user wants to receive.
	// An empty array means all events.
	EventTypes string `gorm:"type:text;not null;default:'[]'" json:"event_types"`
}

// TableName overrides the default GORM table name.
func (EntityWatch) TableName() string {
	return "entity_watches"
}
