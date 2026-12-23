/** Shared SQLite adapter for cross-project Delivery Engine integration tests. */
import { createTestDb } from '../../src/store/sqlite-test-db.js'

export function createSqlitePluginDb() {
  return createTestDb({ plugin: 'agent' }).db
}
