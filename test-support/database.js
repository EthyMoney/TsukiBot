'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function database(realDatabase = false) {
  const file = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const sql =
    `CREATE SCHEMA tsukibot;
    CREATE TABLE tsukibot.profiles(coins char(1000),id char(45) UNIQUE);
    INSERT INTO tsukibot.profiles VALUES ('{BTC,WBTC,BTC}', 'legacy');
    ` +
    file('docs/schema-additions.sql') +
    file('src/schema.sql') +
    file('src/schema.sql');
  const url = realDatabase && process.env.TSUKIBOT_TEST_DB;
  if (url) {
    if (new URL(url).pathname !== '/tsuki_ci') throw new Error('Only an empty tsuki_ci test DB is supported');
    const pool = new (require('pg').Pool)({ connectionString: url });
    await pool.query(sql);
    return pool;
  }

  const db = new (require('@electric-sql/pglite').PGlite)();
  await db.exec(sql);
  const pool = {
    async query(q, values) {
      if (values === undefined && q.includes(';\n') && q.includes('CREATE TABLE')) return db.exec(q);
      const result = await db.query(q, values);
      result.rowCount = result.affectedRows;
      return result;
    },
    connect: async () => ({ ...pool, release() {} }),
    on() {},
    end: () => db.close()
  };
  return pool;
};
