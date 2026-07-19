const db = require('./connection');
const { ensureUser } = require('../services/userService');

function seed() {
  db.exec('DELETE FROM withdrawal_requests; DELETE FROM transactions; DELETE FROM sales; DELETE FROM users;');
  ensureUser('john_doe', 'John Doe');
  const insert = db.prepare(
    `INSERT INTO sales (user_id, brand, earning_paise, status) VALUES (?, ?, ?, 'pending')`
  );
  insert.run('john_doe', 'brand_1', 4000);
  insert.run('john_doe', 'brand_1', 4000);
  insert.run('john_doe', 'brand_1', 4000);
  console.log('Seeded john_doe with 3 pending sales of ₹40 each.');
}

if (require.main === module) seed();
module.exports = { seed };
