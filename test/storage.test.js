'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const jobs = require('../src/jobs');
const personal = require('../src/personal');
const telemetry = require('../src/telemetry');
const reports = require('../src/telemetry-reports');
const budget = require('../src/ai-budget');
const { sumUsage } = require('../src/ai');

// Exercise the actual PostgreSQL queries. The nested tests run in order against the
// same migrated database so a retry sees the state left by the failed attempt.
test('storage and recovery with migrations applied twice', async (t) => {
  const db = await require('../test-support/database')(true);
  t.after(() => db.end());
  reports.init({ dbPool: db });
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const log = [];
  const record = (name, data) => log.push({ name, ...data });
  const notices = [];
  const notify = async (post) => notices.push(post.job_id);

  await t.test('delivery failures preserve the baseline and a retry advances exactly once', async () => {
    const post = await one(`INSERT INTO tsukibot.scheduled_posts
      (guild_id,channel_id,created_by,command,interval_minutes,next_due)
      VALUES ('g','c','u','cg',60,date_trunc('minute',NOW())-interval '140 minutes') RETURNING *`);
    await jobs.enqueuePosts(db);
    await jobs.enqueuePosts(db);
    await jobs.deliver(
      db,
      'post',
      async () => {
        throw Error('temporary');
      },
      record,
      notify
    );
    const read = () => one('SELECT * FROM tsukibot.scheduled_posts');
    assert.equal((await read()).last_run, null);
    assert.equal(log.length, 1);
    assert.equal(log[0].outcome, 'error');
    assert.equal(log[0].params.state, 'pending');
    await db.query('UPDATE tsukibot.deliveries SET retry_at=NOW()');
    await jobs.deliver(db, 'post', async () => {}, record, notify);
    const updated = await read();
    assert.ok(updated.last_run);
    assert.equal(updated.next_due - post.next_due, 180 * 60000);
    assert.equal(log[1].outcome, 'ok');
    await db.query(`UPDATE tsukibot.scheduled_posts SET next_due=NOW()`);
    await jobs.enqueuePosts(db);
    await jobs.deliver(
      db,
      'post',
      async () => {
        throw Object.assign(Error('forbidden'), { code: 50013 });
      },
      record,
      notify
    );
    assert.equal((await read()).paused, true);
    assert.deepEqual(notices, [post.job_id]);
    assert.equal(log[2].params.state, 'failed');
  });

  await t.test('alert claims are exclusive, reclaimable and leave a DM failure visible', async () => {
    const alert = await one(`INSERT INTO tsukibot.pricealerts
      (user_id,coin_id,symbol,coin_name,target_price,direction)
      VALUES ('u','bitcoin','BTC','Bitcoin',10,'above') RETURNING *`);
    await jobs.trigger(db, alert, 11);
    await jobs.trigger(db, alert, 12);
    const task = await jobs.claim(db, 'alert');
    assert.equal(task.payload.price, 11);
    assert.equal(await jobs.claim(db, 'alert'), undefined);
    await db.query(`UPDATE tsukibot.deliveries SET lease_until=NOW()-INTERVAL '1 second' WHERE kind='alert'`);
    await jobs.deliver(
      db,
      'alert',
      async () => {
        throw Object.assign(Error('closed'), { code: 50007 });
      },
      record
    );
    assert.equal(await jobs.finish(db, task, 'sent'), false, 'an expired claim cannot publish a newer outcome');
    assert.equal((await one("SELECT * FROM tsukibot.deliveries WHERE kind='alert'")).state, 'failed');
    assert.equal(log.at(-1).params.delivery, 'failed');
  });

  await t.test('optional alert requests share a hard daily cap across concurrent workers', async () => {
    assert.equal(await jobs.reserveAlertRequest(db, 0), false);
    const results = await Promise.all(Array.from({ length: 5 }, () => jobs.reserveAlertRequest(db, 2)));
    assert.equal(results.filter(Boolean).length, 2);
    assert.equal((await one('SELECT used FROM tsukibot.alert_requests')).used, 2);
  });

  await t.test('snooze and out-of-order quotes cannot retrigger a recurring alert', async () => {
    const alert = await one(`INSERT INTO tsukibot.pricealerts
      (user_id,coin_id,symbol,coin_name,target_price,direction,recurring,snooze_until)
      VALUES ('u','bitcoin','BTC','Bitcoin',12,'above',true,NOW()+INTERVAL '1 day') RETURNING *`);
    const now = Date.now();
    assert.equal((await jobs.trigger(db, alert, 13, now)).rowCount, 0);
    await db.query('UPDATE tsukibot.pricealerts SET snooze_until=NULL WHERE alert_id=$1', [alert.alert_id]);
    assert.equal((await jobs.trigger(db, alert, 13, now)).rowCount, 1);
    assert.equal((await jobs.rearm(db, alert, now - 1)).rowCount, 0);
    assert.equal((await jobs.rearm(db, alert, now + 1)).rowCount, 1);
    assert.equal((await jobs.trigger(db, alert, 14, now)).rowCount, 0);
    assert.equal((await jobs.trigger(db, alert, 14, now + 2)).rowCount, 1);
  });

  await t.test('legacy watchlist migration deduplicates and removal is exact', async () => {
    assert.equal(Number((await reports.getWatchlistCoins(10)).find((x) => x.coin === 'BTC').users), 1);
    await personal.watchlist(db, 'legacy', 'remove', ['btc']);
    assert.deepEqual(
      (await personal.watchlist(db, 'legacy', 'show')).map((x) => x.symbol),
      ['WBTC']
    );
  });

  await t.test('system events do not inflate human or DM counts, late rows survive prune', async () => {
    await db.query(`INSERT INTO tsukibot.usage_events(event_type,command,user_id,guild_id,outcome)
      VALUES ('command','cg','u','g','expired'),('system','http','system',NULL,'ok')`);
    const overview = await reports.getOverview(1);
    assert.equal(Number(overview.users), 1);
    assert.equal(Number(overview.dm_events), 0);
    assert.equal(Number(overview.errors), 1);
    assert.equal(Number((await reports.getDailySeries(1, 'UTC'))[0].users), 1);
    assert.equal(Number((await reports.getHourlyActivity(1, 'UTC'))[0].users), 1);
    const insert = () =>
      db.query(`INSERT INTO tsukibot.usage_events(event_type,command,user_id,occurred_at)
      VALUES ('command','cg','u',NOW()-INTERVAL '3 days')`);
    await insert();
    const preview = await reports.prunePreview(1);
    await insert();
    assert.equal(await reports.pruneOlderThan(1, preview), 1);
    assert.equal(await reports.countOlderThan(1), 1);
  });

  await t.test('AI reserves across requests and keeps partial costs on errors', async () => {
    const limits = { dailyBudgetUsd: 1, perUserDaily: 1, reserveUsd: 0.75 };
    const run = (owner, operation) => budget.run(db, limits, owner, operation, sumUsage);
    await run('u', async () => {
      await assert.rejects(
        run('b', async () => {}),
        { code: 'AI_BUDGET' }
      );
      return { usage: { costUsd: 0.01 } };
    });
    await assert.rejects(
      run('u', async () => {}),
      { code: 'AI_LIMIT' }
    );
    await assert.rejects(
      run('b', async () => {
        budget.observe({ input_tokens: 300 });
        throw Error('partial');
      }),
      /partial/
    );
    const settled = await one("SELECT * FROM tsukibot.ai_usage WHERE owner_id='b'");
    assert.ok(settled.settled && Number(settled.estimate) > 0 && Number(settled.estimate) < 0.75);
  });

  await t.test('personal erasure removes private history without removing guild jobs', async () => {
    await personal.erase(db, 'u');
    assert.equal(await one("SELECT user_id FROM tsukibot.deliveries WHERE kind='alert'"), undefined);
    assert.ok(await one('SELECT job_id FROM tsukibot.scheduled_posts'));
  });

  await t.test('a daily post advances past both its scheduled time and its actual send time', async () => {
    // Freeze the database clock for finish() only. Run the actual time zone and date arithmetic
    // in PostgreSQL so a test is equally useful at midnight and in the middle of the day.
    for (const [due, localTime, sent, expected] of [
      ['2026-12-16T06:00:00Z', '00:00', '2026-12-16T05:59:45Z', '2026-12-17T06:00:00Z'],
      ['2026-12-15T15:00:00Z', '09:00', '2026-12-16T06:01:00Z', '2026-12-16T15:00:00Z'],
      ['2026-03-08T06:00:00Z', '00:00', '2026-03-08T06:00:00Z', '2026-03-09T05:00:00Z']
    ]) {
      const clock = {
        query: (sql, args) => db.query(sql.replaceAll('NOW()', '$' + (args.length + 1) + '::timestamptz'), [...args, sent])
      };
      const post = await one(`INSERT INTO tsukibot.scheduled_posts
        (guild_id,channel_id,created_by,command,interval_minutes,next_due,zone,local_time)
        VALUES ('g','c','u','cg',1440,$1,'America/Chicago',$2) RETURNING job_id`, [due, localTime]);
      const task = await one(`INSERT INTO tsukibot.deliveries(kind,user_id,job_id,due,attempts,payload)
        VALUES ('post','u',$1,$2,1,'{}') RETURNING *`, [post.job_id, due]);
      await jobs.finish(clock, task, 'sent');
      const updated = await one('SELECT next_due FROM tsukibot.scheduled_posts WHERE job_id=$1', [post.job_id]);
      assert.equal(+updated.next_due, Date.parse(expected), 'sent at ' + sent);
    }
  });

  await t.test('a crossing counts once through automatic and manual DM retries', async () => {
    telemetry.init({ dbPool: db });
    const fire = async () => {
      const alert = await one(`INSERT INTO tsukibot.pricealerts
        (user_id,coin_id,symbol,coin_name,target_price,direction)
        VALUES ('owner','bitcoin','BTC','Bitcoin',10,'above') RETURNING *`);
      const trigger = () => jobs.trigger(db, alert, 11, Date.now(), telemetry.recordSystemEvent);
      await trigger();
      await trigger(); // a second worker saw the same price crossing
    };
    const attempt = (send) => jobs.deliver(db, 'alert', send, telemetry.recordSystemEvent);
    const counts = async () => {
      await telemetry.flush();
      const row = await reports.getFeatureActivity(1);
      return [row.alerts_fired, row.alerts_dm, row.alerts_failed].map(Number);
    };

    await fire();
    assert.deepEqual(await counts(), [1, 0, 0]);
    await attempt(async () => { throw Error('temporary'); });
    assert.deepEqual(await counts(), [1, 0, 0]);
    await db.query(`UPDATE tsukibot.deliveries SET retry_at=NOW()
      WHERE kind='alert' AND state='pending'`);
    await attempt(async () => {});
    assert.deepEqual(await counts(), [1, 1, 0]);

    await fire();
    await attempt(async () => { throw Object.assign(Error('closed'), { code: 50007 }); });
    assert.deepEqual(await counts(), [2, 1, 1]);
    await db.query(`UPDATE tsukibot.deliveries SET state='pending',retry_at=NOW(),attempts=0
      WHERE kind='alert' AND state='failed'`);
    await attempt(async () => {});
    assert.deepEqual(await counts(), [2, 2, 0]);

    // Before delivery IDs, the only reliable signal for a temporary failure was its pending state.
    await db.query(`INSERT INTO tsukibot.usage_events(event_type,command,user_id,params) VALUES
      ('system','alert-fired','legacy','{"delivery":"failed","state":"pending"}'),
      ('system','alert-fired','legacy','{"delivery":"dm","state":"sent"}'),
      ('system','alert-fired','legacy','{"delivery":"failed"}')`);
    assert.deepEqual(await counts(), [4, 3, 1]);
  });

  await t.test('abandoned searches group by command and option without exposing search text', async () => {
    telemetry.init({ dbPool: db });
    const search = (id, commandName, name) => telemetry.recordAutocomplete({
      user: { id }, commandName, options: { getFocused: () => ({ name, value: 'private search' }) }
    });
    search('one', 'compare', 'coin1');
    search('one', 'compare', 'coin2');
    search('two', 'compare', 'coin1');
    search('two', 'mc', 'coin');
    search('three', 'compare', 'coin1');
    await telemetry.shutdown();
    const saved = await db.query('SELECT params FROM tsukibot.usage_events WHERE event_type=$1', ['autocomplete']);
    assert.equal(saved.rows.length, 5);
    for (const { params } of saved.rows) assert.deepEqual(Object.keys(params), ['option']);

    // Search rows settle after the last keystroke. A fast submission can predate its search.
    await db.query(`UPDATE tsukibot.usage_events SET occurred_at=NOW()-INTERVAL '5 minutes'
      WHERE event_type='autocomplete'`);
    await db.query(`INSERT INTO tsukibot.usage_events(event_type,command,user_id,occurred_at,params) VALUES
      ('command','compare','three',NOW()-INTERVAL '305 seconds',NULL),
      ('command','mc','two',NOW()-INTERVAL '275 seconds',NULL),
      ('autocomplete','mc','one',NOW(),'{"option":"coin"}'),
      ('autocomplete','compare','one',NOW()-INTERVAL '6 minutes','{"option":"coin1","query":"old private text"}')`);
    const rows = await reports.getAbandonedSearches(1, 10);
    assert.deepEqual(rows.map(r => ({ ...r, searches: Number(r.searches), users: Number(r.users) })), [
      { command: 'compare', option: 'coin1', searches: 3, users: 2 },
      { command: 'compare', option: 'coin2', searches: 1, users: 1 }
    ]);
  });
});
