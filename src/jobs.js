'use strict';

async function transaction(pool, scope, operation) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [scope]);
    const result = await operation(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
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
async function trigger(db, alert, price, observed = Date.now()) {
  const action = alert.recurring
    ? 'UPDATE tsukibot.pricealerts SET armed=false, last_transition=$3'
    : 'DELETE FROM tsukibot.pricealerts';
  return db.query(
    `WITH fired AS (
    ${action} WHERE alert_id=$1 AND armed AND (snooze_until IS NULL OR snooze_until <= NOW())
    AND (last_transition IS NULL OR last_transition < $3::timestamptz)
    AND (expires_at IS NULL OR expires_at > NOW())
    RETURNING *
  ) INSERT INTO tsukibot.deliveries(kind,user_id,payload)
    SELECT 'alert', user_id, jsonb_build_object('id',alert_id,'coin',coin_id,'symbol',symbol,
      'name',coin_name,'target',target_price,'direction',direction,'price',$2::numeric) FROM fired`,
    [alert.alert_id, price, new Date(observed)]
  );
}

async function rearm(db, alert, observed) {
  return db.query(
    `UPDATE tsukibot.pricealerts SET armed=true, last_transition=$2
     WHERE alert_id=$1 AND recurring AND NOT armed AND (snooze_until IS NULL OR snooze_until <= NOW())
     AND (last_transition IS NULL OR last_transition < $2::timestamptz)`,
    [alert.alert_id, new Date(observed)]
  );
}

async function enqueuePosts(db) {
  return db.query(`INSERT INTO tsukibot.deliveries(kind,user_id,job_id,due,payload)
    SELECT 'post',created_by,job_id,next_due,'{}' FROM tsukibot.scheduled_posts
    WHERE NOT paused AND next_due <= NOW() + INTERVAL '30 seconds'
    ON CONFLICT (job_id,due) DO NOTHING`);
}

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

// Preserve the original minute boundary and skip missed periods. Daily wall times respect DST.
async function finish(db, task, state) {
  const result = await db.query(
    `UPDATE tsukibot.deliveries SET state=$2, lease_until=NULL,
    delivered_at=CASE WHEN $2='sent' THEN NOW() ELSE NULL END,
    retry_at=NOW()+LEAST(60,power(2,attempts-1))*INTERVAL '1 minute'
    WHERE delivery_id=$1 AND attempts=$3 AND state='pending' RETURNING delivery_id`,
    [task.delivery_id, state, task.attempts]
  );
  if (!result.rows.length || !task.job_id) return;
  if (state === 'sent') {
    await db.query(
      `UPDATE tsukibot.scheduled_posts SET last_run=NOW(), next_due=CASE
      WHEN local_time IS NOT NULL THEN
        (((NOW() AT TIME ZONE zone)::date + 1 + local_time) AT TIME ZONE zone)
      ELSE next_due + (interval_minutes * INTERVAL '1 minute') *
        GREATEST(1,FLOOR(EXTRACT(EPOCH FROM (NOW()-next_due + INTERVAL '30 seconds'))/(interval_minutes*60))::int+1)
      END WHERE job_id=$1`,
      [task.job_id]
    );
  } else if (state === 'failed') {
    await db.query('UPDATE tsukibot.scheduled_posts SET paused=true WHERE job_id=$1', [task.job_id]);
  }
}

async function deliver(pool, kind, send, record, notify) {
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
      if (!post) continue;
    }
    const started = Date.now();
    let error;
    const heartbeat = setInterval(() => {
      pool
        .query(
          `UPDATE tsukibot.deliveries SET lease_until=NOW()+INTERVAL '5 minutes'
        WHERE delivery_id=$1 AND attempts=$2 AND state='pending'`,
          [task.delivery_id, task.attempts]
        )
        .catch(() => {});
    }, 60000);
    try {
      await send(task, post);
    } catch (err) {
      error = err;
    } finally {
      clearInterval(heartbeat);
    }
    const permanent = error && (task.attempts >= 5 || [50007, 10003, 50001, 50013].includes(error.code));
    const state = !error ? 'sent' : permanent ? 'failed' : 'pending';
    await transaction(pool, 'delivery:' + task.delivery_id, (db) => finish(db, task, state));
    record(kind === 'post' ? 'scheduled-post' : 'alert-fired', {
      userId: task.user_id,
      guildId: post?.guild_id,
      channelId: post?.channel_id,
      subcommand: post?.command || task.payload.direction,
      params: post ? { job_id: String(post.job_id), state } : { delivery: error ? 'failed' : 'dm', state },
      durationMs: Date.now() - started,
      outcome: error ? 'error' : 'ok',
      error
    });
    if (permanent && post) await notify(post).catch(() => {});
  }
}

module.exports = { transaction, reserveAlertRequest, trigger, rearm, enqueuePosts, claim, finish, deliver };
