package models

// Vote represents a user's vote on any SOSBTM entity.
// Unique constraint on (EntityType, EntityID, UserID) ensures one vote per user per entity.
type Vote struct {
	BaseModel
	// EntityType identifies the SOSBTM level ("org", "space", "board", "thread", "message").
	EntityType string `gorm:"type:text;not null;uniqueIndex:idx_vote_unique" json:"entity_type"`
	// EntityID is the UUID of the entity being voted on.
	EntityID string `gorm:"type:text;not null;uniqueIndex:idx_vote_unique" json:"entity_id"`
	UserID   string `gorm:"type:text;not null;uniqueIndex:idx_vote_unique" json:"user_id"`
	Weight   int    `gorm:"default:1" json:"weight"`
}
