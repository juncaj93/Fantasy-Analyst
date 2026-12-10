/**
 * A count that is worked out once and kept in the settings table.
 *
 * ## Why this exists
 *
 * `COUNT(*)` and `COUNT(DISTINCT ...)` read every row they count, and D1 bills
 * every row read. The Data health and Setup screens show a handful of such
 * counts, and an in-memory memo (`SlowRead`) only helps for as long as one
 * Worker isolate stays warm. A cold isolate pays the full pass again, so a
 * count that changes once a day was still being walked 80 to 140 times a day.
 *
 * The settings table is a key/value store, so a count kept there is a new key,
 * not a schema change. A reader costs one row. The count is recomputed only
 * when the thing it counts has changed.
 *
 * ## How a stored count stays honest
 *
 * Each value carries an `anchor`: a short string that changes whenever the
 * counted data changes. Two kinds of anchor are used:
 *
 *   - **a fact the caller already has**, such as the newest snapshot time and
 *     game count that the same screen reads anyway. The stored value is used
 *     only while the anchor still matches, so a new snapshot refreshes it on
 *     the next read. Nothing has to remember to invalidate.
 *   - **a fixed marker**, for data with a single writer. The writer calls
 *     {@link forgetStoredCount} after it writes, and the next read counts once.
 *
 * A missing, unreadable or mismatched value falls back to the live count, so a
 * database that has never stored one behaves exactly as it did before. Storing
 * is best effort: a failed write never fails the read that asked for it.
 *
 * ## One recount at a time (Round 37)
 *
 * The first visit after a change pays for the recount, and a slow recount is
 * slow for everybody who arrives while it runs: each of them reads the settings
 * row, finds the old anchor, and starts a recount of their own. On 9 December
 * 2026 the weekly production sweep did exactly that. Fifty-two page loads in
 * one minute each ran the priced-player count, 136,307 rows apiece, and that
 * minute was 1.43 million of the account's 4.08 million rows for the day.
 *
 * A count that opts in with {@link StoredCountOptions.claimMs} takes a claim on
 * its settings row before it recounts (`claimAt`, a millisecond clock stored
 * inside the same row). A caller who arrives while a claim is fresh, and who has
 * an older stored value to show, gets that older value instead of starting a
 * second recount. The claim is a time stamp, not a lock: it runs out by itself
 * if the request that took it died, and the recount that finishes writes a row
 * with no claim in it. Where there is no earlier value (a brand new database)
 * everybody counts, exactly as before.
 *
 * The only difference a reader can see is for a caller who arrives during
 * somebody else's recount: for under a minute they see the number from the
 * previous snapshot, and the caller who started the recount sees the new one.
 * Nothing shared the in-flight promise itself, on purpose: see `slowRead.ts`
 * for why a promise belongs to one request.
 */

import { nowIso, parseJson, toJson, type Database } from '../db.ts';

const PREFIX = 'counts.';

interface Stored {
  value: number;
  anchor: string;
  at: string;
  /** Millisecond clock of the recount in progress, while there is one. */
  claimAt?: number;
}

export interface StoredCountOptions {
  /**
   * How long a started recount is trusted to finish. Set it to share one
   * recount between callers; leave it out and every miss recounts, as before.
   */
  claimMs?: number;
  /** The clock, for tests. */
  now?: () => number;
}

export interface CountedValue {
  value: number;
  /** ISO time the count was taken, for "as of" labels. */
  asOf: string;
}

/**
 * The count for `name`, from the settings row while `anchor` still matches,
 * otherwise from `compute` (which is then stored).
 */
export async function storedCount(
  db: Database,
  name: string,
  anchor: string,
  compute: () => Promise<number>,
  options: StoredCountOptions = {},
): Promise<CountedValue> {
  const key = PREFIX + name;
  const clock = options.now ?? Date.now;
  let earlier: Partial<Stored> | null = null;
  try {
    const row = await db.prepare('SELECT value_json FROM settings WHERE key = ?').bind(key).first<{ value_json: string }>();
    if (row) {
      const stored = parseJson<Partial<Stored> | null>(row.value_json, null);
      if (stored && stored.anchor === anchor && Number.isFinite(stored.value)) {
        return { value: Number(stored.value), asOf: String(stored.at ?? '') };
      }
      if (stored && Number.isFinite(stored.value)) earlier = stored;
    }
  } catch {
    // Fall through to the live count.
  }

  const claimMs = options.claimMs ?? 0;
  if (claimMs > 0 && earlier) {
    const claimedAt = Number(earlier.claimAt);
    const age = clock() - claimedAt;
    if (Number.isFinite(claimedAt) && age >= 0 && age < claimMs) {
      // Somebody is already recounting. Show what the last recount found.
      return { value: Number(earlier.value), asOf: String(earlier.at ?? '') };
    }
    // Take the claim before the slow part, so the next caller sees it. Best
    // effort: if this write fails the worst case is the old behaviour.
    try {
      await db
        .prepare("UPDATE settings SET value_json = json_set(value_json, '$.claimAt', ?) WHERE key = ?")
        .bind(clock(), key)
        .run();
    } catch {
      // Not claimed; this caller recounts like any other.
    }
  }

  const value = await compute();
  const at = nowIso();
  try {
    await db
      .prepare(
        `INSERT INTO settings (key, value_json, updated_at) VALUES (?,?,?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .bind(key, toJson({ value, anchor, at } satisfies Stored), at)
      .run();
  } catch {
    // Best effort. The caller has its answer.
  }
  return { value, asOf: at };
}

/** Drop a stored count so the next read counts once. Called by the data's writer. */
export async function forgetStoredCount(db: Database, name: string): Promise<void> {
  try {
    await db.prepare('DELETE FROM settings WHERE key = ?').bind(PREFIX + name).run();
  } catch {
    // The anchor is the backstop: a stale value is only ever served for a fixed marker.
  }
}
