// Database module - supports both node:sqlite (preferred) and @libsql/client

const path = require('path');

let db;
let dbType = 'unknown';

function initDatabase() {
  // Priority 1: Use node:sqlite if available (Node 22.5+ with flag)
  try {
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = path.join(__dirname, '..', 'database', 'limitless.db');
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    dbType = 'node:sqlite';
    console.log('📊 Database: node:sqlite (local)');
    return;
  } catch (e) {
    // node:sqlite not available or flag not passed
  }

  // Priority 2: Use @libsql/client (for Vercel/Turso or when specified)
  try {
    const { createClient } = require('@libsql/client');
    const dbUrl = process.env.DATABASE_URL || `file:${path.join(__dirname, '..', 'database', 'limitless.db')}`;
    
    // @libsql/client uses execute() instead of exec()
    const client = createClient({ url: dbUrl });
    
    // Wrap it to have similar API to better-sqlite3/node:sqlite
    db = {
      exec: (sql) => {
        // For schema with multiple statements, split and execute
        const statements = sql.split(';').filter(s => s.trim());
        for (const stmt of statements) {
          if (stmt.trim()) {
            client.execute(stmt.trim() + ';');
          }
        }
      },
      prepare: (sql) => {
        return {
          get: (...params) => {
            const result = client.execute({ sql, args: params });
            return result.rows.length > 0 ? result.rows[0] : undefined;
          },
          all: (...params) => {
            const result = client.execute({ sql, args: params });
            return result.rows;
          },
          run: (...params) => {
            const result = client.execute({ sql, args: params });
            return {
              lastInsertRowid: result.lastInsertRowid || result.lastInsertRowid,
              changes: result.rowsAffected || 0
            };
          }
        };
      }
    };
    
    dbType = 'libsql';
    console.log(`📊 Database: @libsql/client (${dbUrl.startsWith('libsql') ? 'Turso' : 'Local File'})`);
    return;
  } catch (e) {
    console.error('Failed to load @libsql/client:', e.message);
  }

  throw new Error('No database driver available. Please use Node 22.5+ with --experimental-sqlite flag, or install @libsql/client');
}

initDatabase();

// Schema
const schema = `CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, full_name TEXT NOT NULL, email TEXT UNIQUE, phone TEXT, role TEXT NOT NULL DEFAULT 'sales', avatar_color TEXT DEFAULT '#6366f1', status TEXT DEFAULT 'active', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS clients (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, company TEXT, email TEXT, phone TEXT, industry TEXT, status TEXT DEFAULT 'lead', source TEXT, assigned_to INTEGER NOT NULL, estimated_value REAL DEFAULT 0, notes TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (assigned_to) REFERENCES users(id));
CREATE TABLE IF NOT EXISTS client_briefs (id INTEGER PRIMARY KEY AUTOINCREMENT, client_id INTEGER UNIQUE NOT NULL, budget TEXT, goals TEXT, target_audience TEXT, services_interested TEXT, current_challenges TEXT, competitors TEXT, preferences TEXT, internal_notes TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (client_id) REFERENCES clients(id));
CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, client_id INTEGER NOT NULL, call_date DATETIME NOT NULL, duration INTEGER DEFAULT 0, call_type TEXT DEFAULT 'outbound', outcome TEXT DEFAULT 'connected', subject TEXT, notes TEXT, next_follow_up DATE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (user_id) REFERENCES users(id), FOREIGN KEY (client_id) REFERENCES clients(id));
CREATE TABLE IF NOT EXISTS meetings (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, client_id INTEGER NOT NULL, title TEXT NOT NULL, meeting_date DATETIME NOT NULL, duration INTEGER DEFAULT 60, location TEXT, meeting_type TEXT DEFAULT 'in-person', status TEXT DEFAULT 'scheduled', attendees TEXT, agenda TEXT, mom TEXT, decisions TEXT, action_items TEXT, next_meeting DATE, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (user_id) REFERENCES users(id), FOREIGN KEY (client_id) REFERENCES clients(id));
CREATE TABLE IF NOT EXISTS todos (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, title TEXT NOT NULL, description TEXT, due_date DATE, priority TEXT DEFAULT 'medium', status TEXT DEFAULT 'pending', client_id INTEGER, category TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME, FOREIGN KEY (user_id) REFERENCES users(id), FOREIGN KEY (client_id) REFERENCES clients(id));
CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, action TEXT NOT NULL, entity_type TEXT, entity_id INTEGER, description TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (user_id) REFERENCES users(id));
CREATE INDEX IF NOT EXISTS idx_clients_assigned ON clients(assigned_to);
CREATE INDEX IF NOT EXISTS idx_calls_user ON calls(user_id);
CREATE INDEX IF NOT EXISTS idx_calls_client ON calls(client_id);
CREATE INDEX IF NOT EXISTS idx_meetings_user ON meetings(user_id);
CREATE INDEX IF NOT EXISTS idx_meetings_date ON meetings(meeting_date);
CREATE INDEX IF NOT EXISTS idx_todos_user ON todos(user_id);
CREATE INDEX IF NOT EXISTS idx_activities_user ON activities(user_id);`;

try {
  db.exec(schema);
} catch (e) {
  console.error('Schema creation error:', e.message);
}

module.exports = db;
module.exports.dbType = dbType;