/**
 * Round 37: one recount at a time.
 *
 * On 9 December 2026 the weekly production sweep read 1.43 million rows in one
 * quarter hour. Cloudflare's per-minute view put 52 runs of the priced-player
 * count in a single minute, 136,307 rows each (6,960,980 in its query view),
 * all with the same stored anchor: nobody had opened Data health since the odds
 * changed at 01:20 UTC, so the stored count was out of date, the recount was
 * slow, and every page load that arrived while it ran started its own.
 *
 * These tests guard how many times the heavy statement runs when callers pile
 * up, not only what it answers.
 */

import { describe, expect, it } from 'vitest';
import { createTestDb } from './helpers/db.ts';
import { countingDb } from './helpers/countingDb.ts';
import { PRICED_RECOUNT_CLAIM_MS, PropsRepo } from '../src/server/repos/props.ts';
import { storedCount } from '../src/server/repos/storedCounts.ts';

/** A recount that waits until the test lets it finish, and counts how often it was started. */
function gatedCount(answer: () => number) {
  let started = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    compute: async () => {
      started += 1;
      await gate;
      return answer();
    },
    started: () => started,
    release,
  };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * The 9 December minute: a stored count from an older anchor, one caller who
 * has begun recounting, then 51 more page loads before it finishes.
 * Returns how many recounts were started.
 */
async function stampede(options: { claimMs?: number }): Promise<{ recounts: number; answers: number[] }> {
  const db = await createTestDb();
  await storedCount(db, 'props.priced', '2026-12-08T01:20:00Z|201', async () => 622);

  const g = gatedCount(() => 623);
  const first = storedCount(db, 'props.priced', '2026-12-09T01:20:00Z|201', g.compute, options);
  await flush();
  const rest = Array.from({ length: 51 }, () => storedCount(db, 'props.priced', '2026-12-09T01:20:00Z|201', g.compute, options));
  await flush();
  g.release();
  const all = await Promise.all([first, ...rest]);
  return { recounts: g.started(), answers: all.map((r) => r.value) };
}

describe('the 9 December stampede: 52 page loads in a minute', () => {
  it('before: every one of them recounted (52 x 136,307 = 7.09 million rows)', async () => {
    const { recounts } = await stampede({});
    expect(recounts).toBe(52);
  });

  it('after: one recount; the other 51 show the last stored count', async () => {
    const { recounts, answers } = await stampede({ claimMs: PRICED_RECOUNT_CLAIM_MS });
    expect(recounts).toBe(1);
    // The caller who recounted sees the new number; the 51 who arrived meanwhile see the previous one.
    expect(answers[0]).toBe(623);
    expect(answers.slice(1).every((v) => v === 622)).toBe(true);
  });

  it('after the recount lands, everybody reads the new count from one settings row', async () => {
    const db = await createTestDb();
    const counting = countingDb(db);
    await storedCount(counting.db, 'props.priced', 'a1', async () => 622);
    let recounts = 0;
    const compute = async () => {
      recounts += 1;
      return 623;
    };
    await storedCount(counting.db, 'props.priced', 'a2', compute, { claimMs: 60_000 });
    for (let i = 0; i < 50; i++) expect((await storedCount(counting.db, 'props.priced', 'a2', compute, { claimMs: 60_000 })).value).toBe(623);
    expect(recounts).toBe(1);
  });
});

describe('the claim is a time stamp, not a lock', () => {
  it('runs out by itself when the request that took it died', async () => {
    const db = await createTestDb();
    let now = 1_000_000;
    const clock = () => now;
    await storedCount(db, 'props.priced', 'a1', async () => 622, { claimMs: 60_000, now: clock });

    // The first caller takes the claim and its request dies in the recount.
    await expect(
      storedCount(
        db,
        'props.priced',
        'a2',
        async () => {
          throw new Error('request ended');
        },
        { claimMs: 60_000, now: clock },
      ),
    ).rejects.toThrow('request ended');

    let recounts = 0;
    const compute = async () => {
      recounts += 1;
      return 623;
    };

    now += 59_000;
    expect((await storedCount(db, 'props.priced', 'a2', compute, { claimMs: 60_000, now: clock })).value).toBe(622);
    expect(recounts).toBe(0);

    now += 2_000;
    expect((await storedCount(db, 'props.priced', 'a2', compute, { claimMs: 60_000, now: clock })).value).toBe(623);
    expect(recounts).toBe(1);
  });

  it('is not used where there is nothing earlier to show: a new database counts, as before', async () => {
    const db = await createTestDb();
    const g = gatedCount(() => 5);
    const a = storedCount(db, 'props.priced', 'a1', g.compute, { claimMs: 60_000 });
    const b = storedCount(db, 'props.priced', 'a1', g.compute, { claimMs: 60_000 });
    await flush();
    g.release();
    expect((await Promise.all([a, b])).map((r) => r.value)).toEqual([5, 5]);
    expect(g.started()).toBe(2);
  });

  it('leaves every other stored count exactly as it was: no option, no claim', async () => {
    const db = await createTestDb();
    await storedCount(db, 'stats.2025', 'v1', async () => 1);
    const row = await db.prepare('SELECT value_json FROM settings WHERE key = ?').bind('counts.stats.2025').first<{ value_json: string }>();
    expect(JSON.parse(row!.value_json)).not.toHaveProperty('claimAt');
  });
});

describe('the priced-player count on the health screen', () => {
  it('does not start a second recount while one holds the claim', async () => {
    const db = await createTestDb();
    const counting = countingDb(db);
    const repo = new PropsRepo(counting.db);
    const heavy = 'AS priced';

    expect(await repo.pricedPlayerCount('2026-12-08T01:20:00Z|201')).toBe(0);
    expect(counting.callsMatching(heavy)).toBe(1);

    // Another request has begun recounting for the newer odds.
    await db
      .prepare("UPDATE settings SET value_json = json_set(value_json, '$.claimAt', ?) WHERE key = 'counts.props.priced'")
      .bind(Date.now())
      .run();

    for (let i = 0; i < 52; i++) await repo.pricedPlayerCount('2026-12-09T01:20:00Z|201');
    expect(counting.callsMatching(heavy)).toBe(1);
  });

  it('still recounts for the first caller after a change, then reads one row', async () => {
    const db = await createTestDb();
    const counting = countingDb(db);
    const repo = new PropsRepo(counting.db);
    await repo.pricedPlayerCount('t1|3');
    await repo.pricedPlayerCount('t2|4');
    await repo.pricedPlayerCount('t2|4');
    await repo.pricedPlayerCount('t2|4');
    expect(counting.callsMatching('AS priced')).toBe(2);
  });
});
