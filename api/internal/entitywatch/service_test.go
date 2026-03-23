package entitywatch_test

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"

	"github.com/abraderAI/crm-project/api/internal/database"
	"github.com/abraderAI/crm-project/api/internal/entitywatch"
)

func testDB(t *testing.T) *gorm.DB {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "test.db")
	db, err := gorm.Open(sqlite.Open(dbPath+"?_journal_mode=WAL&_busy_timeout=5000"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	_, err = sqlDB.Exec("PRAGMA foreign_keys = ON")
	require.NoError(t, err)
	require.NoError(t, database.Migrate(db))
	return db
}

func TestService_WatchAndList(t *testing.T) {
	db := testDB(t)
	svc := entitywatch.NewService(db)
	ctx := context.Background()

	watch, err := svc.Watch(ctx, "user1", "thread", "thread-1", []string{"thread.updated", "message.created"})
	require.NoError(t, err)
	assert.NotEmpty(t, watch.ID)
	assert.Equal(t, "user1", watch.UserID)
	assert.Equal(t, "thread", watch.EntityType)

	watches, err := svc.ListWatches(ctx, "user1")
	require.NoError(t, err)
	assert.Len(t, watches, 1)
}

func TestService_Watch_Upsert(t *testing.T) {
	db := testDB(t)
	svc := entitywatch.NewService(db)
	ctx := context.Background()

	_, err := svc.Watch(ctx, "user1", "org", "org-1", []string{"org.updated"})
	require.NoError(t, err)

	// Upsert with new event types.
	_, err = svc.Watch(ctx, "user1", "org", "org-1", []string{"org.deleted"})
	require.NoError(t, err)

	watches, err := svc.ListWatches(ctx, "user1")
	require.NoError(t, err)
	assert.Len(t, watches, 1, "upsert should not create a duplicate")
}

func TestService_Unwatch(t *testing.T) {
	db := testDB(t)
	svc := entitywatch.NewService(db)
	ctx := context.Background()

	_, err := svc.Watch(ctx, "user1", "board", "board-1", nil)
	require.NoError(t, err)

	require.NoError(t, svc.Unwatch(ctx, "user1", "board", "board-1"))

	watches, err := svc.ListWatches(ctx, "user1")
	require.NoError(t, err)
	assert.Empty(t, watches)
}

func TestService_ListWatches_Empty(t *testing.T) {
	db := testDB(t)
	svc := entitywatch.NewService(db)
	ctx := context.Background()

	watches, err := svc.ListWatches(ctx, "nobody")
	require.NoError(t, err)
	assert.Empty(t, watches)
}
