/* ------------------------------------------------------------------------
 *
 *                       TsukiBot - src/jobs.js
 *
 * A price crossing and a scheduled post both leave us with a message to
 * deliver. Save that work first so a Discord outage or a bot restart does
 * not make us forget who was waiting for a message.
 *
 * ------------------------------------------------------------------------ */

'use strict';

// A scope is shared across bot processes, e.g. two simultaneous edits to the same watchlist.
// Use the supplied connection for the whole operation. PostgreSQL releases the advisory lock
// at commit or rollback, so we don't have to remember to unlock a pooled connection ourselves.
async function transaction(pool, scope, operation) {
  const db = await pool.connect();
  let releaseErr;
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '10s'");
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope]);
    const result = await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await db.query('ROLLBACK');
    } catch (rollbackErr) {
      releaseErr = rollbackErr;
    }
    throw error;
  } finally {
    db.release(releaseErr);
  }
}

// Count attempts before I/O, even when the request fails. Concurrent workers share the UTC limit.
async function reserveAlertRequest(db, limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2147483647) return false;
  const result = await db.query(
    `INSERT INTO tsukibot.alert_requests AS budget (utc_day, used)
     VALUES ((NOW() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (utc_day) DO UPDATE SET used=budget.used+1
     WHERE budget.used < $1 RETURNING used`,
    [limit]
  );
  return result.rows.length === 1;
}

// Moving an alert to the delivery queue and retiring or disarming it are one operation.
// Only the worker that actually changed the alert gets a row back from RETURNING. The saved
// payload has everything needed for a retry, even after the original one-time alert is gone.
async function trigger(db, alert, price, observed = Date.now(), record) {
  const when = Number.isFinite(observed) ? observed : Date.now();
  const action = alert.recurring
    ? 'UPDATE tsukibot.pricealerts SET armed=false, last_transition=$3'
    : 'DELETE FROM tsukibot.pricealerts';
  const result = await db.query(
    `WITH fired AS (
    ${action} WHERE alert_id=$1 AND armed AND (snooze_until IS NULL OR snooze_until <= NOW())
    AND (last_transition IS NULL OR last_transition < $3::timestamptz)
    AND (expires_at IS NULL OR expires_at > NOW())
    RETURNING *
  ) INSERT INTO tsukibot.deliveries(kind,user_id,payload)
    SELECT 'alert', user_id, jsonb_build_object('id',alert_id,'coin',coin_id,'symbol',symbol,
      'name',coin_name,'target',target_price,'direction',direction,'price',$2::numeric) FROM fired
    RETURNING delivery_id`,
    [alert.alert_id, price, new Date(when)]
  );
  // Only the worker that queued the crossing should count it. A recurring alert gets a
  // fresh delivery ID each time it crosses, while all retries keep the original ID.
  if (result.rows.length) {
    record?.('alert-fired', {
      userId: alert.user_id,
      subcommand: alert.direction,
      params: { delivery_id: String(result.rows[0].delivery_id) }
    });
  }
  return result;
}

// The price has to cross back before we can fire again. Compare the quote's timestamp with
// the last crossing so a slow response can't re-arm an alert using yesterday's price.
async function rearm(db, alert, observed) {
  const when = Number.isFinite(observed) ? observed : Date.now();
  return db.query(
    `UPDATE tsukibot.pricealerts SET armed=true, last_transition=$2
     WHERE alert_id=$1 AND recurring AND NOT armed AND (snooze_until IS NULL OR snooze_until <= NOW())
     AND (last_transition IS NULL OR last_transition < $2::timestamptz)`,
    [alert.alert_id, new Date(when)]
  );
}

// The same post can be due on several successive scans while we wait for Discord.
// The unique (job_id, due) pair gives all of those scans a single delivery to work on.
async function enqueuePosts(db) {
  return db.query(`INSERT INTO tsukibot.deliveries(kind,user_id,job_id,due,payload)
    SELECT 'post',created_by,job_id,next_due,'{}' FROM tsukibot.scheduled_posts
    WHERE NOT paused AND next_due <= NOW() + INTERVAL '30 seconds'
    ON CONFLICT (job_id,due) DO NOTHING`);
}

// SKIP LOCKED lets other workers take the next message. The row lock only lasts for this
// statement. A five-minute lease covers the send and expires if the worker goes away.
async function claim(db, kind) {
  const { rows } = await db.query(
    `WITH candidate AS (
    SELECT delivery_id FROM tsukibot.deliveries d WHERE kind=$1 AND state='pending'
      AND retry_at <= NOW() AND (lease_until IS NULL OR lease_until < NOW())
      AND (kind='alert' OR EXISTS (SELECT 1 FROM tsukibot.scheduled_posts p
        WHERE p.job_id=d.job_id AND NOT paused AND p.next_due=d.due))
    ORDER BY retry_at,delivery_id LIMIT 1 FOR UPDATE SKIP LOCKED
  ) UPDATE tsukibot.deliveries SET attempts=attempts+1, lease_until=NOW()+INTERVAL '5 minutes'
    WHERE delivery_id IN (SELECT delivery_id FROM candidate) RETURNING *`,
    [kind]
  );
  return rows[0];
}

// Timestamps are anchored to whole-minute boundaries and advanced by whole interval multiples
// from their scheduled baseline, with a 30s jitter buffer. Stamping NOW() directly would record
// sub-minute seconds/milliseconds; because node-schedule wakes on :00, that forced every check
// to miss the top-of-minute tick and slip by +1 minute each run, compounding into monotonic drift.
// For a daily post, work out tomorrow's local time first so a clock change doesn't move it an hour.
async function finish(db, task, state) {
  // A worker whose lease expired may still finish late. Match the attempt number before
  // advancing the schedule so it can't overwrite the result of a newer attempt.
  const result = await db.query(
    `UPDATE tsukibot.deliveries SET state=$2, lease_until=NULL,
    delivered_at=CASE WHEN $2='sent' THEN NOW() ELSE NULL END,
    retry_at=NOW()+LEAST(60,power(2,LEAST(GREATEST(attempts-1,0),6)))*INTERVAL '1 minute'
    WHERE delivery_id=$1 AND attempts=$3 AND state='pending' RETURNING delivery_id`,
    [task.delivery_id, state, task.attempts]
  );
  if (!result.rows.length) return false;
  if (!task.job_id) return true;
  if (state === 'sent') {
    await db.query(
      `UPDATE tsukibot.scheduled_posts SET last_run=NOW(), next_due=CASE
      WHEN local_time IS NOT NULL AND zone IS NOT NULL THEN
        GREATEST(
          (((next_due AT TIME ZONE zone)::date + 1 + local_time) AT TIME ZONE zone),
          (((NOW() AT TIME ZONE zone)::date +
            CASE WHEN (NOW() AT TIME ZONE zone)::time >= local_time THEN 1 ELSE 0 END
            + local_time) AT TIME ZONE zone)
        )
      ELSE next_due + (interval_minutes * INTERVAL '1 minute') *
        GREATEST(1,FLOOR(EXTRACT(EPOCH FROM (NOW()-next_due + INTERVAL '30 seconds'))/(interval_minutes*60))::int+1)
      END WHERE job_id=$1`,
      [task.job_id]
    );
  } else if (state === 'failed') {
    await db.query('UPDATE tsukibot.scheduled_posts SET paused=true WHERE job_id=$1', [task.job_id]);
  }
  return true;
}

const DELIVERY_TIMEOUT_MS = 120000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Delivery timed out after ${ms}ms`);
      err.code = 'DELIVERY_TIMEOUT';
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Limit each pass so a backlog can't keep the timer busy indefinitely. The send happens
// outside the transaction. A crash after Discord accepts it can still lead to a retry,
// so the caller uses the delivery ID to build the same Discord nonce on each attempt.
async function deliver(pool, kind, send, record, notify, { timeoutMs = DELIVERY_TIMEOUT_MS } = {}) {
  for (let i = 0; i < 20; i++) {
    const task = await claim(pool, kind);
    if (!task) break;
    let post;
    if (task.job_id) {
      const result = await pool.query(
        `UPDATE tsukibot.scheduled_posts SET last_attempt=NOW()
        WHERE job_id=$1 AND NOT paused AND next_due=(SELECT due FROM tsukibot.deliveries WHERE delivery_id=$2) RETURNING *`,
        [task.job_id, task.delivery_id]
      );
      post = result.rows[0];
      if (!post) {
        // The job was paused, deleted, or rescheduled between claim and lock: release the lease cleanly.
        await pool
          .query(
            `UPDATE tsukibot.deliveries SET lease_until=NULL, attempts=GREATEST(0, attempts-1)
             WHERE delivery_id=$1 AND attempts=$2 AND state='pending'`,
            [task.delivery_id, task.attempts]
          )
          .catch(() => {});
        continue;
      }
    }
    const started = Date.now();
    let error;
    let hbPending = Promise.resolve();
    const heartbeat = setInterval(() => {
      hbPending = pool
        .query(
          `UPDATE tsukibot.deliveries SET lease_until=NOW()+INTERVAL '5 minutes'
           WHERE delivery_id=$1 AND attempts=$2 AND state='pending' AND lease_until IS NOT NULL`,
          [task.delivery_id, task.attempts]
        )
        .catch(() => {});
    }, 60000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();
    try {
      await withTimeout(Promise.resolve().then(() => send(task, post)), timeoutMs);
    } catch (err) {
      error = err;
    } finally {
      clearInterval(heartbeat);
      await hbPending;
    }
    // Closed DMs (50007), Unknown Channel, Missing Access and Missing Permissions need
    // someone to intervene. Keep failed DMs private and pause an unreachable scheduled post.
    const permanent = error && (task.attempts >= 5 || [50007, 10003, 50001, 50013].includes(error.code));
    const state = !error ? 'sent' : permanent ? 'failed' : 'pending';
    const finished = await transaction(pool, 'delivery:' + task.delivery_id, (db) => finish(db, task, state));
    if (!finished) continue; // A stale worker mustn't overwrite a newer result in the reports either.
    record(kind === 'post' ? 'scheduled-post' : 'alert-delivery', {
      userId: task.user_id,
      guildId: post?.guild_id,
      channelId: post?.channel_id,
      subcommand: post?.command || task.payload?.direction,
      params: post ? { job_id: String(post.job_id), state } :
        { delivery_id: String(task.delivery_id), delivery: error ? state : 'dm', state },
      durationMs: Date.now() - started,
      outcome: error ? 'error' : 'ok',
      error
    });
    if (permanent && post && typeof notify === 'function') await notify(post).catch(() => {});
  }
}

module.exports = { transaction, reserveAlertRequest, trigger, rearm, enqueuePosts, claim, finish, deliver };
