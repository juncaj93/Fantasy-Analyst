/**
 * Round 37: the priced-player count that read 1.4 million rows in one quarter hour.
 *
 * Read-only: SELECTs only (the `d1Http` helper refuses anything else), and it
 * prints the rows D1 itself says each statement read. Run it through the Probe
 * workflow, which holds it back past 50 percent of today's D1 reads.
 *
 * What it answers:
 *   1. What the stored count and the odds stamp look like right now.
 *   2. How many weekly snapshots and quotes the count walks (the shape).
 *   3. Which snapshots landed around the 9 December sweep (did the cache key
 *      change under it?).
 *   4. The query plan and the rows read by the live count, once.
 *   5. With COMPARE=yes, the same count by a cheaper statement, rows read and
 *      answer side by side.
 */

import { d1Http } from './lib/d1Http.ts';

const db = await d1Http();
const rowsBefore = () => db.rowsRead();
async function all(sql, ...params) {
  const before = rowsBefore();
  const { results } = await db.prepare(sql).bind(...params).all();
  return { rows: results, read: rowsBefore() - before };
}
const show = (label, v) => console.log(`${label}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);

console.log('== 1. stored values');
for (const key of ['counts.props.priced', 'props.week.stamp', 'props.week.freshness']) {
  const { rows, read } = await all('SELECT key, substr(value_json, 1, 400) AS v, updated_at FROM settings WHERE key = ?', key);
  console.log(`  ${key}  (read ${read})`, rows[0] ? JSON.stringify(rows[0]) : 'NOT STORED');
}

console.log('\n== 2. shape');
show('  snapshots by scope', (await all('SELECT scope, COUNT(*) AS n, COUNT(DISTINCT event_id) AS events FROM prop_snapshots GROUP BY scope')).rows);
const perEvent = await all(
  `SELECT event_id, COUNT(*) AS looks,
          SUM(CASE WHEN json_extract(raw_json, '$.delta') IS NULL THEN 1 ELSE 0 END) AS full_copies,
          MAX(fetched_at) AS newest, MIN(game_start) AS game_start
     FROM prop_snapshots WHERE scope = 'week' GROUP BY event_id ORDER BY game_start`,
);
console.log(`  weekly snapshots per game (read ${perEvent.read}):`);
for (const r of perEvent.rows) console.log(`    ${r.game_start}  looks ${r.looks}  full ${r.full_copies}  newest ${r.newest}`);
show('  quotes in week snapshots', (await all("SELECT COUNT(*) AS n FROM player_props WHERE scope = 'week'")).rows[0]);

console.log('\n== 3. snapshots near the 9 Dec sweep (11:30 to 12:30 UTC)');
const near = await all(
  "SELECT id, event_id, fetched_at FROM prop_snapshots WHERE scope = 'week' AND fetched_at >= '2026-12-09T11:30' AND fetched_at < '2026-12-09T12:30' ORDER BY fetched_at",
);
for (const r of near.rows) console.log(`    ${r.fetched_at}  ${r.event_id}  #${r.id}`);
if (near.rows.length === 0) console.log('    none');

const LIVE = `WITH base AS (
           SELECT event_id, MAX(fetched_at) AS since
             FROM prop_snapshots
            WHERE scope = 'week' AND json_extract(raw_json, '$.delta') IS NULL
            GROUP BY event_id
         ),
         looks AS (
           SELECT ps.id, ps.event_id, ps.fetched_at
             FROM prop_snapshots ps
             LEFT JOIN base ON base.event_id = ps.event_id
            WHERE ps.scope = 'week' AND ps.fetched_at >= COALESCE(base.since, '')
         ),
         lines AS (
           SELECT pp.player_id, pp.market, ps.event_id, pp.consensus_method,
                  ROW_NUMBER() OVER (PARTITION BY pp.player_id, pp.market, ps.event_id
                                     ORDER BY ps.fetched_at DESC, pp.id DESC) AS rn
             FROM player_props pp JOIN prop_snapshots ps ON ps.id = pp.snapshot_id
            WHERE pp.snapshot_id IN (SELECT id FROM looks) AND pp.player_id IS NOT NULL
         )
         SELECT COUNT(DISTINCT l.player_id) AS priced FROM lines l WHERE l.rn = 1 AND l.consensus_method <> 'none'`;

console.log('\n== 4. the live count');
const plan = await all(`EXPLAIN QUERY PLAN ${LIVE}`);
for (const r of plan.rows) console.log(`    ${r.id}.${r.parent}  ${r.detail}`);
const live = await all(LIVE);
console.log(`  answer ${JSON.stringify(live.rows[0])}  rows read ${live.read}`);

const parts = [
  ['base (full copies, newest per game)', "SELECT event_id, MAX(fetched_at) AS since FROM prop_snapshots WHERE scope = 'week' AND json_extract(raw_json, '$.delta') IS NULL GROUP BY event_id"],
  ['looks (snapshots on or after it)', `WITH base AS (SELECT event_id, MAX(fetched_at) AS since FROM prop_snapshots WHERE scope = 'week' AND json_extract(raw_json, '$.delta') IS NULL GROUP BY event_id)
     SELECT ps.id FROM prop_snapshots ps LEFT JOIN base ON base.event_id = ps.event_id WHERE ps.scope = 'week' AND ps.fetched_at >= COALESCE(base.since, '')`],
];
for (const [label, sql] of parts) {
  const r = await all(sql);
  console.log(`  ${label}: ${r.rows.length} rows out, ${r.read} rows read`);
}

if (process.env.COMPARE === 'yes') {
  console.log('\n== 5. candidates');
  const file = process.env.CANDIDATES;
  if (file) {
    const { candidates } = await import(file);
    for (const [label, sql] of candidates) {
      const r = await all(sql);
      const same = JSON.stringify(r.rows[0]) === JSON.stringify(live.rows[0]);
      console.log(`  ${label}: answer ${JSON.stringify(r.rows[0])} ${same ? 'SAME' : 'DIFFERENT'}  rows read ${r.read}  (live ${live.read})`);
    }
  }
}
console.log(`\ntotal rows D1 reported reading: ${db.rowsRead()} in ${db.statements()} statements`);
