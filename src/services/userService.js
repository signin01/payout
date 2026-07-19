const db = require('../db/connection');

function ensureUser(userId, name = userId) {
  const existing = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (existing) return existing;
  db.prepare('INSERT INTO users (id, name, withdrawable_balance) VALUES (?, ?, 0)')
    .run(userId, name);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
}

function getUser(userId) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) {
    const err = new Error(`User '${userId}' not found`);
    err.statusCode = 404;
    throw err;
  }
  return user;
}

module.exports = { ensureUser, getUser };
