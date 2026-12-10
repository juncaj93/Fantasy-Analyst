/**
 * Which queries the nightly production sweep spends its D1 rows on (finding D2).
 *
 * Read-only: Cloudflare's GraphQL Analytics API, no SQL, no user data.
 *
 * `d1 insights` ranks queries over whole days, and `probe-d1-usage-hours`
 * buckets a day by hour without saying which query. The sweep is a burst inside
 * one window, so this asks for rows read per query inside the sweep's window
 * and inside a quiet window of the same length, and prints both and the
 * difference: what the sweep added, query by query.
 *
 *   SWEEP_FROM=2026-10-07T00:00:00Z SWEEP_TO=2026-10-07T02:00:00Z \
 *   QUIET_FROM=2026-10-07T03:00:00Z QUIET_TO=2026-10-07T05:00:00Z \
 *   node scripts/probe-d1-sweep-queries.mjs
 *
 * The defaults are the 9 December window (12:00 to 12:15 UTC, the scheduled
 * sweep that GitHub started 11 hours late; 1.43 million rows) against the quiet
 * quarter hour an hour before it. Round 37.
 * The account comes from ACCOUNT_ID, or from the token's own account list.
 */

const ENDPOINT = 'https://api.cloudflare.com/client/v4/graphql';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
/*
 * The Probe workflow hands on only its `steps` input, so the four times can come
 * from there too: STEPS="sweepFrom|sweepTo|quietFrom|quietTo" (ISO, UTC).
 */
const fromSteps = (process.env.STEPS ?? '').split('|').map((t) => t.trim()).filter(Boolean);
const [sf, st, qf, qt] = fromSteps.length === 4 ? fromSteps : [];
const SWEEP = [process.env.SWEEP_FROM ?? sf ?? '2026-12-09T12:00:00Z', process.env.SWEEP_TO ?? st ?? '2026-12-09T12:15:00Z'];
const QUIET = [process.env.QUIET_FROM ?? qf ?? '2026-12-09T11:00:00Z', process.env.QUIET_TO ?? qt ?? '2026-12-09T11:15:00Z'];
const TOP = Number(process.env.TOP ?? (fromSteps.length === 4 ? 14 : 25));

if (!TOKEN) {
  console.error('CLOUDFLARE_API_TOKEN is not set.');
  process.exit(1);
}

async function account() {
  if (process.env.ACCOUNT_ID) return process.env.ACCOUNT_ID;
  const res = await fetch('https://api.cloudflare.com/client/v4/accounts', { headers: { authorization: `Bearer ${TOKEN}` } });
  const body = await res.json().catch(() => null);
  return body?.result?.[0]?.id ?? null;
}

async function graphql(query, variables = {}) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(async () => ({ errors: [{ message: `HTTP ${res.status}` }] }));
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join(' | '));
  return body.data;
}

const unwrap = (t) => {
  while (t && !t.name) t = t.ofType;
  return t?.name ?? null;
};
const fieldsOf = async (name) =>
  (await graphql(`query F($n: String!) { __type(name: $n) { fields { name type { name kind ofType { name kind ofType { name kind ofType { name } } } } } } }`, { n: name }))
    ?.__type?.fields ?? [];

const ACCOUNT = await account();
if (!ACCOUNT) {
  console.error('Could not resolve the Cloudflare account id.');
  process.exit(1);
}
/*
 * Round 37: this account holds a second site's database, and its queries rank
 * beside this app's. Name the database, so the ranking is this app's alone.
 */
const dbRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database?name=fantasy_analyst`, {
  headers: { authorization: `Bearer ${TOKEN}` },
}).then((r) => r.json()).catch(() => null);
const DB_ID = dbRes?.result?.find?.((d) => d.name === 'fantasy_analyst')?.uuid ?? null;
console.log(DB_ID ? 'database: fantasy_analyst only' : 'database: could not resolve fantasy_analyst, ranking the whole account');
const root = (await graphql('{ __schema { queryType { name } } }')).__schema.queryType.name;
const viewer = unwrap((await fieldsOf(root)).find((f) => f.name === 'viewer').type);
const acct = unwrap((await fieldsOf(viewer)).find((f) => f.name === 'accounts').type);
const accountFields = await fieldsOf(acct);
const groupField = accountFields.find((f) => f.name === 'd1QueriesAdaptiveGroups');
if (!groupField) {
  console.error(`No d1QueriesAdaptiveGroups on ${acct}. D1 fields: ${accountFields.filter((f) => /d1/i.test(f.name)).map((f) => f.name).join(', ')}`);
  process.exit(1);
}
const groupType = unwrap(groupField.type);
const groupFields = await fieldsOf(groupType);
const dims = (await fieldsOf(unwrap(groupFields.find((f) => f.name === 'dimensions').type))).map((f) => f.name);
const sums = (await fieldsOf(unwrap(groupFields.find((f) => f.name === 'sum').type))).map((f) => f.name);
const queryDim = dims.find((d) => /^query$/i.test(d)) ?? dims.find((d) => /query/i.test(d));
const readKey = sums.find((s) => /^rows?_?read/i.test(s));
const countField = groupFields.find((f) => f.name === 'count') ? 'count' : null;
console.log(`dimensions: ${dims.join(', ')}`);
console.log(`sums: ${sums.join(', ')}`);
if (!queryDim || !readKey) {
  console.error('No query dimension or rows-read metric to rank by.');
  process.exit(1);
}

async function window([from, to]) {
  const data = await graphql(
    `query Q($a: String!, $from: Time!, $to: Time!) {
       viewer { accounts(filter: { accountTag: $a }) {
         d1QueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $from, datetime_lt: $to${DB_ID ? `, databaseId: "${DB_ID}"` : ''} }, orderBy: [sum_${readKey}_DESC]) {
           dimensions { ${queryDim} }
           sum { ${readKey} }
           ${countField ?? ''}
         }
       } }
     }`,
    { a: ACCOUNT, from, to },
  );
  const rows = data?.viewer?.accounts?.[0]?.d1QueriesAdaptiveGroups ?? [];
  const out = new Map();
  for (const r of rows) {
    const q = String(r.dimensions?.[queryDim] ?? '').replace(/\s+/g, ' ').trim();
    const hit = out.get(q) ?? { rows: 0, calls: 0 };
    hit.rows += Number(r.sum?.[readKey] ?? 0);
    hit.calls += Number(r.count ?? 0);
    out.set(q, hit);
  }
  return out;
}

const sweep = await window(SWEEP);
const quiet = await window(QUIET);
const total = (m) => [...m.values()].reduce((a, v) => a + v.rows, 0);
console.log(`\nsweep window ${SWEEP[0]} to ${SWEEP[1]}: ${total(sweep).toLocaleString('en-GB')} rows`);
console.log(`quiet window ${QUIET[0]} to ${QUIET[1]}: ${total(quiet).toLocaleString('en-GB')} rows`);
console.log(`\nrank  added rows   sweep rows (calls)   quiet rows   query`);
const ranked = [...sweep.entries()]
  .map(([q, v]) => ({ q, ...v, quiet: quiet.get(q)?.rows ?? 0, added: v.rows - (quiet.get(q)?.rows ?? 0) }))
  .sort((a, b) => b.added - a.added)
  .slice(0, TOP);
ranked.forEach((r, i) => {
  console.log(
    `${String(i + 1).padStart(4)}  ${String(r.added).padStart(10)}   ${String(r.rows).padStart(10)} (${String(r.calls).padStart(4)})   ${String(r.quiet).padStart(10)}   ${r.q.slice(0, 150)}`,
  );
});

/*
 * Round 37: when, minute by minute, did the top query run inside the window?
 * A burst of calls inside a few seconds is a stampede (several callers each
 * paying for a count nobody has stored yet); one call every few minutes is a
 * cadence. The two have different fixes.
 */
if (ranked[0]) {
  const head = ranked[0].q.slice(0, 60);
  const data = await graphql(
    `query M($a: String!, $from: Time!, $to: Time!) {
       viewer { accounts(filter: { accountTag: $a }) {
         d1QueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $from, datetime_lt: $to${DB_ID ? `, databaseId: "${DB_ID}"` : ''} }, orderBy: [datetimeMinute_ASC]) {
           dimensions { datetimeMinute ${queryDim} }
           sum { ${readKey} }
           ${countField ?? ''}
         }
       } }
     }`,
    { a: ACCOUNT, from: SWEEP[0], to: SWEEP[1] },
  );
  const rows = (data?.viewer?.accounts?.[0]?.d1QueriesAdaptiveGroups ?? []).filter((r) =>
    String(r.dimensions?.[queryDim] ?? '').replace(/\s+/g, ' ').trim().startsWith(head),
  );
  console.log(`\nper minute, the top query (${head}...)`);
  for (const r of rows) console.log(`  ${r.dimensions.datetimeMinute}  calls ${r.count ?? '?'}  rows ${r.sum?.[readKey]}`);
}
