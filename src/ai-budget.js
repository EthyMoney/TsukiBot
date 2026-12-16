/* ------------------------------------------------------------------------
 *
 *                       TsukiBot - src/ai-budget.js
 *
 * One answer can take several calls to Claude. Count the request once for
 * the user's allowance, but include every reported call in its cost.
 *
 * ------------------------------------------------------------------------ */

'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { transaction } = require('./jobs');
// Each concurrent answer gets its own list. A tool call or continuation can report usage
// before a later step fails, in which case there won't be a final answer to read it from.
const observations = new AsyncLocalStorage();

function observe(usage) {
  if (usage) observations.getStore()?.push(usage);
}

// Reserve before contacting the provider. Keep unresolved reservations through the UTC
// day when the provider may have charged for a request without returning its usage.
async function run(pool, limits, owner, operation, sumUsage) {
  const dailyBudgetUsd = Number(limits?.dailyBudgetUsd);
  const perUserDaily = Number(limits?.perUserDaily);
  const reserveUsd = Number(limits?.reserveUsd);
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0 ||
      !Number.isFinite(perUserDaily) || perUserDaily <= 0 ||
      !Number.isFinite(reserveUsd) || reserveUsd <= 0) {
    throw new RangeError('AI budget limits must be positive finite numbers');
  }
  // Check the remaining budget and reserve a place under the same lock across all workers.
  // Admins and shared background jobs have no owner here, but still count towards spend.
  const id = await transaction(pool, 'ai-budget', async (db) => {
    const {
      rows: [usage]
    } = await db.query(
      `SELECT COALESCE(SUM(estimate),0) AS spend,
      COUNT(*) FILTER (WHERE owner_id=$1) AS requests FROM tsukibot.ai_usage
      WHERE created_at >= date_trunc('day',NOW(),'UTC')`,
      [owner]
    );
    const spend = Number(usage.spend);
    if (owner && Number(usage.requests) >= perUserDaily) {
      throw Object.assign(new Error('Daily user allowance exhausted'), { code: 'AI_LIMIT', ownerId: owner });
    }
    const amount = Math.min(reserveUsd, dailyBudgetUsd);
    if (!Number.isFinite(spend) || spend + amount > dailyBudgetUsd + 1e-9) {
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
  let failed = false;
  let failure;
  try {
    result = await observations.run(usages, operation);
    return result;
  } catch (err) {
    failed = true;
    failure = err;
    throw err;
  } finally {
    // The returned total already includes the observed calls. Adding both would bill them twice.
    const cost = usages.length ? sumUsage(usages).costUsd : result?.usage?.costUsd;
    if (Number.isFinite(cost) && cost >= 0) {
      await pool
        .query('UPDATE tsukibot.ai_usage SET estimate=$2,settled=true WHERE id=$1', [id, cost])
        .catch(() => {});
    } else if (failed && usages.length === 0 && isRefundablePreProviderFailure(failure)) {
      // Provider rejected before generating or we never reached it; release the unused slot.
      await pool.query('DELETE FROM tsukibot.ai_usage WHERE id=$1', [id]).catch(() => {});
    }
  }
}

function isRefundablePreProviderFailure(err) {
  if (!err) return false;
  if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 429) return true;
  const name = String(err.name || '');
  return ['RateLimitError', 'AuthenticationError', 'PermissionDeniedError', 'BadRequestError', 'APIConnectionError'].includes(name);
}

// If two people ask about the same price move at once, share the work in this process.
// Drop the promise on success or failure so a rejected request can't poison the next one.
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
