package entitystate_test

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
	"github.com/abraderAI/crm-project/api/internal/entitystate"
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

func TestService_SetAndGetState(t *testing.T) {
	db := testDB(t)
	svc := entitystate.NewService(db)
	ctx := context.Background()

	require.NoError(t, svc.SetState(ctx, "org", "org-1", "locked", "user1", true))

	val, err := svc.GetState(ctx, "org", "org-1", "locked")
	require.NoError(t, err)
	assert.True(t, val)
}

func TestService_GetState_DefaultFalse(t *testing.T) {
	db := testDB(t)
	svc := entitystate.NewService(db)
	ctx := context.Background()

	val, err := svc.GetState(ctx, "space", "space-1", "pinned")
	require.NoError(t, err)
	assert.False(t, val, "missing state should default to false")
}

func TestService_SetState_UpdateExisting(t *testing.T) {
	db := testDB(t)
	svc := entitystate.NewService(db)
	ctx := context.Background()

	require.NoError(t, svc.SetState(ctx, "thread", "t1", "hidden", "user1", true))
	require.NoError(t, svc.SetState(ctx, "thread", "t1", "hidden", "user2", false))

	val, err := svc.GetState(ctx, "thread", "t1", "hidden")
	require.NoError(t, err)
	assert.False(t, val, "second write should overwrite first")
}

func TestService_GetAllStates(t *testing.T) {
	db := testDB(t)
	svc := entitystate.NewService(db)
	ctx := context.Background()

	require.NoError(t, svc.SetState(ctx, "board", "b1", "locked", "u1", true))
	require.NoError(t, svc.SetState(ctx, "board", "b1", "hidden", "u1", false))

	states, err := svc.GetAllStates(ctx, "board", "b1")
	require.NoError(t, err)
	assert.Equal(t, true, states["locked"])
	assert.Equal(t, false, states["hidden"])
}

func TestService_MultipleEntities_Independent(t *testing.T) {
	db := testDB(t)
	svc := entitystate.NewService(db)
	ctx := context.Background()

	require.NoError(t, svc.SetState(ctx, "org", "org-A", "locked", "u1", true))
	require.NoError(t, svc.SetState(ctx, "org", "org-B", "locked", "u1", false))

	valA, _ := svc.GetState(ctx, "org", "org-A", "locked")
	valB, _ := svc.GetState(ctx, "org", "org-B", "locked")
	assert.True(t, valA)
	assert.False(t, valB)
}
