'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { transaction } = require('./jobs');
const observations = new AsyncLocalStorage();

function observe(usage) {
  if (usage) observations.getStore()?.push(usage);
}

// Reserve before contacting the provider. Keep unresolved reservations through the UTC
// day when the provider may have charged for a request without returning its usage.
async function run(pool, limits, owner, operation, sumUsage) {
  const { dailyBudgetUsd, perUserDaily, reserveUsd } = limits;
  const amount = Math.min(reserveUsd, dailyBudgetUsd);
  const id = await transaction(pool, 'ai-budget', async (db) => {
    const {
      rows: [usage]
    } = await db.query(
      `SELECT COALESCE(SUM(estimate),0) AS spend,
      COUNT(*) FILTER (WHERE owner_id=$1) AS requests FROM tsukibot.ai_usage
      WHERE created_at >= date_trunc('day',NOW(),'UTC')`,
      [owner]
    );
    if (owner && Number(usage.requests) >= perUserDaily) {
      throw Object.assign(new Error('Daily user allowance exhausted'), { code: 'AI_LIMIT' });
    }
    if (Number(usage.spend) + amount > dailyBudgetUsd + 1e-9) {
      throw Object.assign(new Error('Daily budget exhausted'), { code: 'AI_BUDGET' });
    }
    const { rows } = await db.query('INSERT INTO tsukibot.ai_usage(owner_id,estimate) VALUES ($1,$2) RETURNING id', [
      owner,
      amount
    ]);
    return rows[0].id;
  });
  const usages = [];
  let result;
  try {
    result = await observations.run(usages, operation);
    return result;
  } finally {
    const cost = usages.length ? sumUsage(usages).costUsd : result?.usage?.costUsd;
    if (Number.isFinite(cost) && cost >= 0) {
      await pool.query('UPDATE tsukibot.ai_usage SET estimate=$2,settled=true WHERE id=$1', [id, cost]);
    }
  }
}

const inFlight = new Map();
function shared(key, operation) {
  if (!inFlight.has(key)) {
    inFlight.set(
      key,
      Promise.resolve()
        .then(operation)
        .finally(() => inFlight.delete(key))
    );
  }
  return inFlight.get(key);
}
module.exports = { run, shared, observe };
