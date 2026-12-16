'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function database(realDatabase = false) {
  const file = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  // Start with the real docs/base.sql legacy table and a legacy .tbpa row.
  // Applying src/schema.sql twice simulates a restart and catches non-idempotent migrations.
  const sql =
    file('docs/base.sql') +
    "\nINSERT INTO tsukibot.profiles VALUES ('{BTC,WBTC,BTC}', 'legacy') ON CONFLICT (id) DO NOTHING;\n" +
    file('docs/schema-additions.sql') +
    file('src/schema.sql') +
    file('src/schema.sql');
  // Only the storage suite opts into CI's empty PostgreSQL database. Other callers
  // get their own disposable PGlite instance even when the variable is present.
  const url = realDatabase && process.env.TSUKIBOT_TEST_DB;
  if (url) {
    if (new URL(url).pathname !== '/tsuki_ci') throw new Error('Only an empty tsuki_ci test DB is supported');
    const pool = new (require('pg').Pool)({ connectionString: url });
    if (process.env.TSUKIBOT_SKIP_DDL !== 'true') {
      await pool.query(sql);
    }
    return pool;
  }

  const db = new (require('@electric-sql/pglite').PGlite)();
  await db.exec(sql);

  // PGlite runs on a single PostgreSQL session, so serialize connect() callers
  // to prevent concurrent BEGIN/COMMIT transactions from interleaving.
  let lock = Promise.resolve();
  const pool = {
    async query(q, values) {
      if (values === undefined && /;\s*\S/.test(q)) return db.exec(q);
      const result = await db.query(q, values);
      result.rowCount = result.affectedRows || result.rows.length;
      return result;
    },
    connect() {
      let releaseLock;
      const next = new Promise((resolve) => {
        releaseLock = resolve;
      });
      const prev = lock;
      lock = prev.then(() => next);
      return prev.then(() => {
        let released = false;
        return {
          query: pool.query,
          release() {
            if (released) return;
            released = true;
            releaseLock();
          }
        };
      });
    },
    on() {},
    end: () => db.close()
  };
  return pool;
};
