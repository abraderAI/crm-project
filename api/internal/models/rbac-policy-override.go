package models

import "time"

// RBACPolicyOverride stores the active RBAC policy override as a singleton JSON record.
// It is stored in its own table, separate from system_settings, to prevent the override
// from leaking into the public admin settings endpoint.
//
// Only one row exists at any time; the "singleton" key is used as the primary key.
type RBACPolicyOverride struct {
	Key       string    `gorm:"type:text;primaryKey"`
	Value     string    `gorm:"type:text;not null;default:'{}'"`
	UpdatedBy string    `gorm:"type:text"`
	UpdatedAt time.Time `gorm:"autoUpdateTime"`
}

// TableName overrides the default table name.
func (RBACPolicyOverride) TableName() string {
	return "rbac_policy_overrides"
}
