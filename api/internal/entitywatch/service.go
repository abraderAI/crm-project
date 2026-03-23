// Package entitywatch provides HTTP endpoints for watching SOSBTM entities.
// A watch subscription records that a user wants to receive events for a
// specific entity (org, space, board, thread).
package entitywatch

import (
	"context"
	"encoding/json"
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

// WatchInput is the request body for creating a watch.
type WatchInput struct {
	// EventTypes lists the event types to receive; empty means all events.
	EventTypes []string `json:"event_types"`
}

// Service manages entity watch subscriptions.
type Service struct {
	db *gorm.DB
}

// NewService creates a new entity watch Service.
func NewService(db *gorm.DB) *Service {
	return &Service{db: db}
}

// Watch creates or updates a watch for the user on the entity.
func (s *Service) Watch(ctx context.Context, userID, entityType, entityID string, eventTypes []string) (*models.EntityWatch, error) {
	if len(eventTypes) == 0 {
		eventTypes = []string{}
	}
	typesJSON, err := json.Marshal(eventTypes)
	if err != nil {
		return nil, fmt.Errorf("encoding event types: %w", err)
	}

	watch := models.EntityWatch{
		UserID:     userID,
		EntityType: entityType,
		EntityID:   entityID,
		EventTypes: string(typesJSON),
	}
	result := s.db.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}, {Name: "entity_type"}, {Name: "entity_id"}},
			DoUpdates: clause.AssignmentColumns([]string{"event_types"}),
		}).
		Create(&watch)
	if result.Error != nil {
		return nil, fmt.Errorf("creating watch: %w", result.Error)
	}
	return &watch, nil
}

// Unwatch removes the user's watch on the entity. Returns nil when no watch existed.
func (s *Service) Unwatch(ctx context.Context, userID, entityType, entityID string) error {
	result := s.db.WithContext(ctx).Unscoped().
		Where("user_id = ? AND entity_type = ? AND entity_id = ?", userID, entityType, entityID).
		Delete(&models.EntityWatch{})
	if result.Error != nil {
		return fmt.Errorf("removing watch: %w", result.Error)
	}
	return nil
}

// ListWatches returns all watches for a user.
func (s *Service) ListWatches(ctx context.Context, userID string) ([]models.EntityWatch, error) {
	var watches []models.EntityWatch
	if err := s.db.WithContext(ctx).Where("user_id = ?", userID).Find(&watches).Error; err != nil {
		return nil, fmt.Errorf("listing watches: %w", err)
	}
	return watches, nil
}

// Handler provides HTTP handlers for watch operations.
type Handler struct {
	service *Service
}

// NewHandler creates a new watch Handler.
func NewHandler(service *Service) *Handler {
	return &Handler{service: service}
}

// WatchEntityFunc returns an http.HandlerFunc that creates a watch on an entity.
func (h *Handler) WatchEntityFunc(entityType, paramName string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		entityID := chi.URLParam(r, paramName)
		if entityID == "" {
			apierrors.BadRequest(w, "missing entity identifier")
			return
		}

		uc := auth.GetUserContext(r.Context())
		if uc == nil {
			apierrors.Unauthorized(w, "authentication required")
			return
		}

		var input WatchInput
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil {
			// Empty body is valid — means watch all events.
			input = WatchInput{}
		}

		watch, err := h.service.Watch(r.Context(), uc.UserID, entityType, entityID, input.EventTypes)
		if err != nil {
			apierrors.InternalError(w, "failed to create watch")
			return
		}

		response.JSON(w, http.StatusOK, watch)
	}
}

// UnwatchEntityFunc returns an http.HandlerFunc that removes a watch from an entity.
func (h *Handler) UnwatchEntityFunc(entityType, paramName string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		entityID := chi.URLParam(r, paramName)
		if entityID == "" {
			apierrors.BadRequest(w, "missing entity identifier")
			return
		}

		uc := auth.GetUserContext(r.Context())
		if uc == nil {
			apierrors.Unauthorized(w, "authentication required")
			return
		}

		if err := h.service.Unwatch(r.Context(), uc.UserID, entityType, entityID); err != nil {
			apierrors.InternalError(w, "failed to remove watch")
			return
		}

		response.NoContent(w)
	}
}
