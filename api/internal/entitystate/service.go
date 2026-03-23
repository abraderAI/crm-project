// Package entitystate provides a generic service for managing named boolean states
// (pin, lock, hide) across any SOSBTM entity via the entity_states table.
package entitystate

import (
	"context"
	"fmt"
	"net/http"

	"github.com/go-chi/chi/v5"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/abraderAI/crm-project/api/internal/auth"
	"github.com/abraderAI/crm-project/api/internal/models"
	apierrors "github.com/abraderAI/crm-project/api/pkg/errors"
	"github.com/abraderAI/crm-project/api/pkg/response"
)

// Service provides set/get operations on the entity_states table.
type Service struct {
	db *gorm.DB
}

// NewService creates a new entity state Service.
func NewService(db *gorm.DB) *Service {
	return &Service{db: db}
}

// SetState creates or updates a state entry for the entity.
func (s *Service) SetState(ctx context.Context, entityType, entityID, stateKey, setBy string, value bool) error {
	state := models.EntityState{
		EntityType: entityType,
		EntityID:   entityID,
		StateKey:   stateKey,
		StateValue: value,
		SetBy:      setBy,
	}
	result := s.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "entity_type"}, {Name: "entity_id"}, {Name: "state_key"}},
			DoUpdates: clause.AssignmentColumns([]string{"state_value", "set_by"}),
		}).
		Create(&state)
	if result.Error != nil {
		return fmt.Errorf("setting entity state: %w", result.Error)
	}
	return nil
}

// GetState returns the current value of a state for an entity.
// Returns false when no record exists (default state is false).
func (s *Service) GetState(ctx context.Context, entityType, entityID, stateKey string) (bool, error) {
	var state models.EntityState
	err := s.db.WithContext(ctx).
		Where("entity_type = ? AND entity_id = ? AND state_key = ?", entityType, entityID, stateKey).
		First(&state).Error
	if err == gorm.ErrRecordNotFound {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("getting entity state: %w", err)
	}
	return state.StateValue, nil
}

// GetAllStates returns all state entries for an entity as a key→value map.
func (s *Service) GetAllStates(ctx context.Context, entityType, entityID string) (map[string]bool, error) {
	var states []models.EntityState
	if err := s.db.WithContext(ctx).
		Where("entity_type = ? AND entity_id = ?", entityType, entityID).
		Find(&states).Error; err != nil {
		return nil, fmt.Errorf("getting entity states: %w", err)
	}
	result := make(map[string]bool, len(states))
	for _, s := range states {
		result[s.StateKey] = s.StateValue
	}
	return result, nil
}

// Handler provides HTTP handlers for entity state operations.
type Handler struct {
	service *Service
}

// NewHandler creates a new entity state Handler.
func NewHandler(service *Service) *Handler {
	return &Handler{service: service}
}

// SetStateFunc returns an http.HandlerFunc that sets a named state to the given value
// for the entity identified by entityType and the chi URL parameter paramName.
func (h *Handler) SetStateFunc(entityType, paramName, stateKey string, value bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		entityID := chi.URLParam(r, paramName)
		if entityID == "" {
			apierrors.BadRequest(w, "missing entity identifier")
			return
		}

		uc := auth.GetUserContext(r.Context())
		setBy := ""
		if uc != nil {
			setBy = uc.UserID
		}

		if err := h.service.SetState(r.Context(), entityType, entityID, stateKey, setBy, value); err != nil {
			apierrors.InternalError(w, fmt.Sprintf("failed to set %s state", stateKey))
			return
		}

		response.JSON(w, http.StatusOK, map[string]any{
			"entity_type": entityType,
			"entity_id":   entityID,
			stateKey:      value,
		})
	}
}

// GetStatesFunc returns an http.HandlerFunc that returns all states for an entity.
func (h *Handler) GetStatesFunc(entityType, paramName string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		entityID := chi.URLParam(r, paramName)
		if entityID == "" {
			apierrors.BadRequest(w, "missing entity identifier")
			return
		}

		states, err := h.service.GetAllStates(r.Context(), entityType, entityID)
		if err != nil {
			apierrors.InternalError(w, "failed to get entity states")
			return
		}

		response.JSON(w, http.StatusOK, map[string]any{
			"entity_type": entityType,
			"entity_id":   entityID,
			"states":      states,
		})
	}
}
