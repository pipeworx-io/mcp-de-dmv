interface McpToolDefinition {
  name: string;
  description: string;
  /** Human-facing one-liner (fleet #1967). Optional; consumers fall back to
   *  description. Kept in step with shared/src/types.ts — scripts/lib/
   *  check-inlined-types.mjs reports drift at publish time. */
  summary?: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    anyOf?: Array<{ required: string[] }>;
    oneOf?: Array<{ required: string[] }>;
    allOf?: Array<{ required: string[] }>;
  };
  outputSchema?: Record<string, unknown>;
}

interface McpToolExport {
  tools: McpToolDefinition[];
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  meter?: { credits: number };
  cost?: Record<string, unknown>;
  provider?: string;
}

/**
 * Runtime helpers for packs that wrap government open-data platforms.
 *
 * Socrata (SODA), CKAN, and ArcGIS FeatureServer/MapServer between them back a large share
 * of US state and municipal data, and every pack over them re-implements the same fetch,
 * timeout, retry, and shaping code. These helpers are deliberately small and dependency-free
 * so `scripts/publish-pack.sh` can inline them into a standalone published pack.
 *
 * State agency servers are slow and occasionally hostile: expect stalls, WAF interstitials
 * served with a 200 or 403, and columns whose names disagree between two datasets on the same
 * portal. `govFetchJson` therefore retries once by default and raises a message the caller can
 * turn into a `{ found: false, reason, hint }` rather than a bare throw.
 */

const DEFAULT_UA = 'pipeworx-mcp/1.0 (+https://pipeworx.io)';
const DEFAULT_TIMEOUT_MS = 15_000;

interface GovFetchOpts {
  /** Sent as Accept; defaults to application/json. */
  accept?: string;
  /** Socrata app token, sent as X-App-Token. Public endpoints work without one. */
  appToken?: string;
  /** Per-attempt budget. State ArcGIS servers routinely need >12s under load. */
  timeoutMs?: number;
  /** Extra attempts after the first. Defaults to 1. */
  retries?: number;
  userAgent?: string;
}

async function govFetchText(url: string, opts: GovFetchOpts = {}): Promise<string> {
  const retries = opts.retries ?? 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const headers: Record<string, string> = {
        'User-Agent': opts.userAgent ?? DEFAULT_UA,
        Accept: opts.accept ?? 'application/json',
      };
      if (opts.appToken) headers['X-App-Token'] = opts.appToken;
      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`upstream ${res.status}${body ? `: ${body.slice(0, 180)}` : ''}`);
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt === retries) break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function govFetchJson<T = unknown>(url: string, opts: GovFetchOpts = {}): Promise<T> {
  const text = await govFetchText(url, opts);
  try {
    return JSON.parse(text) as T;
  } catch {
    // A WAF interstitial arrives as HTML on the JSON path; say so plainly, because the
    // alternative reads to a caller as our own parsing bug.
    const looksLikeChallenge = /<html|just a moment|captcha/i.test(text.slice(0, 400));
    throw new Error(
      looksLikeChallenge
        ? `upstream returned an HTML challenge page instead of JSON (${text.slice(0, 90).replace(/\s+/g, ' ')})`
        : `upstream returned non-JSON (${text.slice(0, 120)})`,
    );
  }
}

// ── Socrata (SODA 2.x) ──────────────────────────────────────────────

interface SoqlQuery {
  select?: string;
  where?: string;
  group?: string;
  order?: string;
  limit?: number;
  offset?: number;
}

/** Escape a value for interpolation into a SoQL string literal. */
function soqlEscape(v: string): string {
  return v.replace(/'/g, "''");
}

function soqlUrl(domain: string, resource: string, q: SoqlQuery): string {
  const p = new URLSearchParams();
  if (q.select) p.set('$select', q.select);
  if (q.where) p.set('$where', q.where);
  if (q.group) p.set('$group', q.group);
  if (q.order) p.set('$order', q.order);
  p.set('$limit', String(q.limit ?? 1000));
  if (q.offset) p.set('$offset', String(q.offset));
  return `https://${domain}/resource/${resource}.json?${p.toString()}`;
}

async function soqlRows<T = Record<string, string>>(
  domain: string,
  resource: string,
  q: SoqlQuery,
  opts: GovFetchOpts = {},
): Promise<T[]> {
  return govFetchJson<T[]>(soqlUrl(domain, resource, q), opts);
}

/**
 * A Socrata dataset's last row update, as YYYY-MM-DD, for an `as_of` field. Best-effort:
 * resolves to null rather than failing a call that otherwise has data.
 */
async function soqlUpdatedAt(
  domain: string,
  resource: string,
  opts: GovFetchOpts = {},
): Promise<string | null> {
  try {
    const meta = await govFetchJson<{ rowsUpdatedAt?: number }>(
      `https://${domain}/api/views/${resource}.json`,
      { ...opts, retries: 0 },
    );
    return meta.rowsUpdatedAt ? new Date(meta.rowsUpdatedAt * 1000).toISOString().slice(0, 10) : null;
  } catch {
    return null;
  }
}

/** Largest value of a column, e.g. the latest `year_month` a dataset carries. */
async function soqlMax(
  domain: string,
  resource: string,
  column: string,
  opts: GovFetchOpts = {},
): Promise<string | null> {
  try {
    const rows = await soqlRows<Record<string, string>>(
      domain,
      resource,
      { select: `max(${column}) as mx` },
      opts,
    );
    return rows[0]?.mx ?? null;
  } catch {
    return null;
  }
}

// ── CKAN ────────────────────────────────────────────────────────────

/** CKAN's read-only SQL endpoint (datastore_search_sql). */
async function ckanSql<T = Record<string, string>>(
  domain: string,
  sql: string,
  opts: GovFetchOpts = {},
): Promise<T[]> {
  const body = await govFetchJson<{
    success?: boolean;
    result?: { records?: T[] };
    error?: unknown;
  }>(`https://${domain}/api/3/action/datastore_search_sql?sql=${encodeURIComponent(sql)}`, opts);
  if (!body.success || !body.result?.records) {
    throw new Error(`CKAN rejected the query: ${JSON.stringify(body.error ?? {}).slice(0, 200)}`);
  }
  return body.result.records;
}

async function ckanRows<T = Record<string, unknown>>(
  domain: string,
  resourceId: string,
  limit: number,
  opts: GovFetchOpts = {},
): Promise<T[]> {
  const body = await govFetchJson<{ result?: { records?: T[] } }>(
    `https://${domain}/api/3/action/datastore_search?resource_id=${resourceId}&limit=${limit}`,
    opts,
  );
  return body.result?.records ?? [];
}

// ── ArcGIS (FeatureServer / MapServer) ──────────────────────────────

interface ArcgisFeature {
  attributes: Record<string, unknown>;
  geometry?: { x?: number; y?: number };
}

interface ArcgisQueryOpts extends GovFetchOpts {
  where?: string;
  outFields?: string;
  orderBy?: string;
  limit?: number;
  /** Request geometry in WGS84. Many layers store State Plane, so read lat/lng from here
   *  rather than from XCOORD/YCOORD attribute columns. */
  geometry?: boolean;
  distinct?: boolean;
}

async function arcgisQuery(layerUrl: string, o: ArcgisQueryOpts = {}): Promise<ArcgisFeature[]> {
  const p = new URLSearchParams({
    where: o.where ?? '1=1',
    outFields: o.outFields ?? '*',
    returnGeometry: o.geometry ? 'true' : 'false',
    f: 'json',
  });
  if (o.geometry) p.set('outSR', '4326');
  if (o.orderBy) p.set('orderByFields', o.orderBy);
  if (o.limit) p.set('resultRecordCount', String(o.limit));
  if (o.distinct) p.set('returnDistinctValues', 'true');
  const body = await govFetchJson<{ features?: ArcgisFeature[]; error?: { message?: string } }>(
    `${layerUrl}/query?${p.toString()}`,
    o,
  );
  if (body.error) throw new Error(`ArcGIS: ${body.error.message ?? 'query rejected'}`);
  return body.features ?? [];
}

/** Turn "Y"/"Yes"/"true" flag columns into a list of human-readable service labels. */
function arcgisFlagLabels(
  attrs: Record<string, unknown>,
  labelByField: Record<string, string>,
): string[] {
  return Object.entries(labelByField)
    .filter(([field]) => /^(y|yes|true)$/i.test(String(attrs[field] ?? '')))
    .map(([, label]) => label);
}

// ── Small shaping utilities ─────────────────────────────────────────

/** A recoverable "no answer" result. The hint should name something that does work. */
function govNotFound(
  reason: string,
  hint: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { found: false, reason, hint, ...extra };
}

function govNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (s === '') return null;
  // Parse as-is first. Socrata returns an all-zero aggregate as "0E-24", and stripping
  // non-numeric characters turns that into "0-24" → NaN, i.e. a real zero reported as
  // unknown. Number() understands scientific notation, so only fall back to stripping
  // for values carrying formatting (currency symbols, thousands separators).
  const direct = Number(s);
  if (Number.isFinite(direct)) return direct;
  // Require a digit before stripping: otherwise "abc" reduces to "" and Number("") is 0,
  // reporting a parse failure as a real zero.
  if (!/\d/.test(s)) return null;
  const stripped = Number(s.replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(stripped) ? stripped : null;
}

/** Trimmed string argument, or undefined when absent or blank. */
function govString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === '' ? undefined : s;
}

function govLimit(raw: unknown, def: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(Math.floor(n), max);
}

/** Case-insensitive substring test that tolerates a missing haystack. */
function govContains(hay: unknown, needle: string): boolean {
  return typeof hay === 'string' && hay.toLowerCase().includes(needle.toLowerCase());
}

/** Join day/hours pairs into one line, dropping closed and empty days. */
function govJoinHours(parts: Array<[string, unknown]>): string | null {
  const out = parts
    .filter(([, v]) => v && String(v).trim() && !/^closed$/i.test(String(v).trim()))
    .map(([day, v]) => `${day} ${String(v).trim()}`);
  return out.length ? out.join('; ') : null;
}
/**
 * Delaware DMV MCP — registered vehicles by fuel type, EV adoption, the state's electric
 * vehicle and charging-equipment rebate awards, and reported traffic crashes. Keyless.
 *
 * One pack per state agency: Delaware's DMV (a division of DelDOT) publishes a statewide
 * fuel-type snapshot with ten rows, which has nothing in common with California's ZIP-level
 * snapshot or Connecticut's vehicle-level EV file. Each state therefore gets its own tools
 * with its own real arguments, rather than a union schema where `county` and `zip` exist and
 * are silently ignored.
 *
 * Sources (all verified live 2026-07-29):
 *   data.delaware.gov ity3-3688 — Registered Vehicles by Fuel Type (statewide, refreshed 2026-07-01)
 *   data.delaware.gov 8z8z-di7f — State Rebates for Alternative Fuel Vehicles (7,758 awards)
 *   data.delaware.gov a9zd-p6sk — Electric Vehicle Charging Equipment Rebates (776 awards)
 *   data.delaware.gov 827n-m6xc — Public Crash Data (reported crashes, 2009 onward)
 *
 * Two labelling traps this pack normalises, because both mislead a reader who takes the raw
 * values at face value:
 *   - The fuel snapshot spells plug-in hybrids "Electric+Gas" and battery-electric vehicles
 *     "Electric". Read alone, "Electric+Gas" looks like a flex-fuel or dual-fuel category.
 *   - The rebate files were typed by hand: "New Castle", "new Castle" and "New Caslte" are
 *     the same county, and "Electric", "electric" and "BEV" the same vehicle type.
 *
 * Every tool resolves to a shaped object and never throws; a query Delaware cannot answer at
 * this grain comes back as { found: false, reason, hint } naming a tool or state that can.
 */


const UA = 'pipeworx-mcp-de-dmv/1.0 (+https://pipeworx.io)';
const DOMAIN = 'data.delaware.gov';

const FUEL_RESOURCE = 'ity3-3688';
const VEHICLE_REBATE_RESOURCE = '8z8z-di7f';
const CHARGER_REBATE_RESOURCE = 'a9zd-p6sk';
const CRASH_RESOURCE = '827n-m6xc';

const FUEL_SOURCE = `data.delaware.gov — Delaware DMV Registered Vehicles by Fuel Type (${FUEL_RESOURCE})`;
const VEHICLE_REBATE_SOURCE = `data.delaware.gov — Delaware Clean Vehicle Rebate Program, State Rebates for Alternative Fuel Vehicles (${VEHICLE_REBATE_RESOURCE})`;
const CHARGER_REBATE_SOURCE = `data.delaware.gov — Delaware Electric Vehicle Charging Equipment Rebates (${CHARGER_REBATE_RESOURCE})`;
const CRASH_SOURCE = `data.delaware.gov — Delaware Public Crash Data (${CRASH_RESOURCE})`;

/** Exact `fuel_type` labels as Delaware publishes them. */
const BATTERY_ELECTRIC_LABEL = 'Electric';
const PLUGIN_HYBRID_LABEL = 'Electric+Gas';
const ELECTRIC_LABEL_NOTE =
  'Delaware labels battery-electric vehicles "Electric" and plug-in hybrids "Electric+Gas"; ' +
  '"Electric+Gas" is a plug-in hybrid (a battery charged from the grid plus a petrol engine), not a flex-fuel or dual-fuel vehicle.';

/** Plain words a caller is likely to pass → the exact label Delaware publishes. */
const FUEL_ALIASES: Record<string, string> = {
  gas: 'Gas', gasoline: 'Gas', petrol: 'Gas',
  diesel: 'Diesel',
  electric: 'Electric', ev: 'Electric', bev: 'Electric', 'battery electric': 'Electric',
  phev: 'Electric+Gas', hybrid: 'Electric+Gas',
  'plug-in hybrid': 'Electric+Gas', 'plug in hybrid': 'Electric+Gas', 'electric+gas': 'Electric+Gas',
  propane: 'Propane', lpg: 'Propane',
  cng: 'Comp. Nat. Gas', 'natural gas': 'Comp. Nat. Gas',
  ethanol: 'Ethanol', e85: 'Ethanol',
  'liquefied gas': 'Liquefied Gas', lng: 'Liquefied Gas',
};

const DE_COUNTIES = ['New Castle', 'Kent', 'Sussex'];

/**
 * The rebate files carry hand-typed county names — "new Castle", "New Caslte", and the city
 * "Newark" in the county column. Fold anything recognisable onto the three real counties so
 * a group-by is not split across four spellings of New Castle.
 */
function canonCounty(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const low = s.toLowerCase();
  if (low.startsWith('new c')) return 'New Castle';
  if (low.startsWith('kent')) return 'Kent';
  if (low.startsWith('sussex')) return 'Sussex';
  return s;
}

/** Same problem in the rebate vehicle-type column: Electric / electric / BEV. */
function canonVehicleType(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === 'bev' || low === 'electric') return 'Electric';
  if (low.replace(/[\s-]/g, '') === 'pluginhybrid') return 'Plug-in Hybrid';
  return s;
}

/** Merge grouped rows whose keys collapse onto the same canonical label. */
function mergeGroups(
  rows: Array<{ key: string | null; n: number; amount?: number | null }>,
): Array<{ key: string; n: number; amount?: number | null }> {
  const byKey = new Map<string, { key: string; n: number; amount: number | null }>();
  for (const r of rows) {
    const key = r.key ?? 'unspecified';
    const cur = byKey.get(key) ?? { key, n: 0, amount: r.amount === undefined ? null : 0 };
    cur.n += r.n;
    if (r.amount !== undefined && r.amount !== null) cur.amount = (cur.amount ?? 0) + r.amount;
    byKey.set(key, cur);
  }
  return [...byKey.values()]
    .sort((a, b) => b.n - a.n)
    .map((r) => (r.amount === null ? { key: r.key, n: r.n } : r));
}

const tools: McpToolExport['tools'] = [
  {
    name: 'de_dmv_vehicle_registrations',
    description:
      'Count vehicles registered in Delaware by fuel type from the Delaware DMV\'s own statewide snapshot: petrol, diesel, battery-electric, plug-in hybrid, propane, compressed natural gas, ethanol and the residual "Other (Or None)" category, with a statewide total of every registered vehicle. Answers "how many vehicles are registered in Delaware", "how many diesel vehicles are registered in Delaware", and "how many electric cars are in Delaware". Delaware publishes this as one statewide row per fuel type, refreshed monthly, so the returned total is the whole Delaware fleet. Delaware writes plug-in hybrids as "Electric+Gas". For EV share of the fleet use de_dmv_ev_adoption; for Delaware rebate awards use de_dmv_ev_rebates.',
    inputSchema: {
      type: 'object',
      properties: {
        fuel_type: {
          type: 'string',
          description: 'Fuel or drivetrain to filter to; plain words map to Delaware\'s labels, e.g. "electric", "diesel", "gas", "plug-in hybrid", "propane", "cng".',
        },
      },
    },
  },
  {
    name: 'de_dmv_ev_adoption',
    description:
      'Measure electric-vehicle adoption in Delaware from DMV registration counts: how many battery-electric and plug-in hybrid vehicles are registered statewide and what share of every registered Delaware vehicle they represent. Returns the plug-in total, the battery-electric and plug-in hybrid counts separately, and the plug-in share of the whole fleet. Answers "what percentage of cars in Delaware are electric", "how many EVs are registered in Delaware", and "how many plug-in hybrids are in Delaware". Delaware publishes this statewide, refreshed monthly. For the rebates Delaware paid on EV purchases use de_dmv_ev_rebates; for home and workplace charger rebates use de_dmv_charger_rebates.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'de_dmv_ev_rebates',
    description:
      'Look up Delaware Clean Vehicle Rebate Program awards: the cash rebates Delaware paid residents and businesses for buying an electric, plug-in hybrid, propane or natural-gas vehicle, with the award amount, county, city, ZIP code, purchase date, vehicle type, make, model and model year. Answers "does Delaware have an EV rebate and how much is it", "how much has Delaware paid in EV rebates", "which EV models got the most Delaware rebates", and "EV rebates in Sussex County". Covers 7,758 awards from 2015 onward totalling about $17.2M. Group by county, city, ZIP, vehicle type, make, model, model year or purchase year.',
    inputSchema: {
      type: 'object',
      properties: {
        group_by: {
          type: 'string',
          description: 'Breakdown dimension: vehicle_type (default), county, city, zip, make, model, model_year, purchase_year.',
        },
        county: { type: 'string', description: 'Delaware county: "New Castle", "Kent" or "Sussex".' },
        make: { type: 'string', description: 'Vehicle make, matched as a substring, e.g. "Tesla", "Ford".' },
        vehicle_type: { type: 'string', description: 'Rebated vehicle type, e.g. "Electric", "Plug-in Hybrid", "Propane".' },
        purchase_year: { type: 'string', description: 'Four-digit year of purchase, e.g. "2024".' },
        limit: { type: ['number', 'string'], description: 'Max rows to return (default 25, max 200).' },
      },
    },
  },
  {
    name: 'de_dmv_charger_rebates',
    description:
      'Look up Delaware EV charging-equipment rebate awards: the rebates Delaware paid toward buying and installing a home or workplace electric-vehicle charging station, with the rebate amount, the cost of the station, its brand, and the city, ZIP code and county it was installed in. Answers "does Delaware pay for a home EV charger", "how much is the Delaware charging station rebate", "which charger brands did Delaware rebate", and "EV charger rebates in New Castle County". Covers 776 awards for years 2015 onward, and reports the average rebate against the average station cost.',
    inputSchema: {
      type: 'object',
      properties: {
        group_by: {
          type: 'string',
          description: 'Breakdown dimension: brand (default), county, city, zip, year.',
        },
        county: { type: 'string', description: 'Delaware county: "New Castle", "Kent" or "Sussex".' },
        brand: { type: 'string', description: 'Charging-station brand, matched as a substring, e.g. "Tesla", "ChargePoint".' },
        year: { type: 'string', description: 'Four-digit award year, e.g. "2024".' },
        limit: { type: ['number', 'string'], description: 'Max rows to return (default 25, max 200).' },
      },
    },
  },
  {
    name: 'de_dmv_crash_stats',
    description:
      'Count reported traffic crashes in Delaware from the state\'s Public Crash Data file, broken down by year, county, weather, light condition, road surface, impact type or day of week, with filters for alcohol-involved, drug-involved, pedestrian, motorcycle, bicycle and work-zone crashes. Answers "how many car crashes happen in Delaware each year", "how many drunk driving crashes in Delaware", "pedestrian crashes in New Castle County", and "how many crashes involved a motorcycle in Delaware". Covers roughly 37,000 reported crashes a year for crash years 2009 through 2025, in the three Delaware counties: New Castle, Kent and Sussex.',
    inputSchema: {
      type: 'object',
      properties: {
        group_by: {
          type: 'string',
          description: 'Breakdown dimension: year (default), county, weather, light, road_surface, impact, day_of_week, crash_class.',
        },
        year: { type: 'string', description: 'Four-digit crash year, 2009–2025, e.g. "2025".' },
        county: { type: 'string', description: 'Delaware county: "New Castle", "Kent" or "Sussex".' },
        alcohol_involved: { type: 'boolean', description: 'true to count only crashes flagged as alcohol-involved.' },
        drug_involved: { type: 'boolean', description: 'true to count only crashes flagged as drug-involved.' },
        pedestrian_involved: { type: 'boolean', description: 'true to count only crashes involving a pedestrian.' },
        motorcycle_involved: { type: 'boolean', description: 'true to count only crashes involving a motorcycle.' },
        bicycle_involved: { type: 'boolean', description: 'true to count only crashes involving a bicycle.' },
        work_zone: { type: 'boolean', description: 'true to count only crashes in a work zone.' },
        limit: { type: ['number', 'string'], description: 'Max rows to return (default 30, max 200).' },
      },
    },
  },
];

// ── Handlers ────────────────────────────────────────────────────────

interface FuelRow {
  fuel_type?: string;
  vehicle_count?: string;
}

async function loadFuelRows(): Promise<FuelRow[]> {
  return soqlRows<FuelRow>(DOMAIN, FUEL_RESOURCE, { limit: 100 }, { userAgent: UA });
}

async function vehicleRegistrations(args: Record<string, unknown>): Promise<unknown> {
  const rows = await loadFuelRows();
  if (!rows.length) {
    return govNotFound('upstream_empty', 'data.delaware.gov returned no registration rows; retry once.');
  }
  // The snapshot is every fuel category for the whole state, so its sum is the real fleet size.
  const total = rows.reduce((a, r) => a + (govNumber(r.vehicle_count) ?? 0), 0);

  const rawFuel = govString(args, 'fuel_type');
  const fuel = rawFuel ? FUEL_ALIASES[rawFuel.toLowerCase()] ?? rawFuel : undefined;
  const shaped = rows
    .map((r) => ({ fuel_type: r.fuel_type ?? null, vehicles: govNumber(r.vehicle_count) }))
    .filter((r) => !fuel || govContains(r.fuel_type, fuel))
    .sort((a, b) => (b.vehicles ?? 0) - (a.vehicles ?? 0));

  if (!shaped.length) {
    return govNotFound(
      'no_matching_fuel_type',
      `Delaware publishes these exact fuel labels: ${rows.map((r) => r.fuel_type).filter(Boolean).join(', ')}. Retry with one of them, or omit fuel_type for the whole mix.`,
      { requested_fuel_type: rawFuel, resolved_to: fuel, total_vehicles: total },
    );
  }

  return {
    state: 'DE',
    grain: 'registered vehicles by fuel type, statewide snapshot',
    as_of: await soqlUpdatedAt(DOMAIN, FUEL_RESOURCE, { userAgent: UA }),
    source: FUEL_SOURCE,
    total_vehicles: total,
    ...(fuel ? { filters_applied: { fuel_type: fuel } } : {}),
    rows: shaped,
    note: ELECTRIC_LABEL_NOTE,
  };
}

async function evAdoption(_args: Record<string, unknown>): Promise<unknown> {
  const rows = await loadFuelRows();
  if (!rows.length) {
    return govNotFound('upstream_empty', 'data.delaware.gov returned no registration rows; retry once.');
  }
  const total = rows.reduce((a, r) => a + (govNumber(r.vehicle_count) ?? 0), 0);
  const countOf = (label: string) =>
    govNumber(rows.find((r) => r.fuel_type === label)?.vehicle_count) ?? 0;
  const bev = countOf(BATTERY_ELECTRIC_LABEL);
  const phev = countOf(PLUGIN_HYBRID_LABEL);
  const plugin = bev + phev;
  const pct = (n: number) => (total ? Math.round((n / total) * 1000) / 10 : null);

  return {
    state: 'DE',
    grain: 'plug-in vehicle counts and share of every registered vehicle, statewide snapshot',
    as_of: await soqlUpdatedAt(DOMAIN, FUEL_RESOURCE, { userAgent: UA }),
    source: FUEL_SOURCE,
    total_vehicles: total,
    plugin_vehicles: plugin,
    plugin_share_pct: pct(plugin),
    battery_electric_vehicles: bev,
    battery_electric_share_pct: pct(bev),
    plugin_hybrid_vehicles: phev,
    plugin_hybrid_share_pct: pct(phev),
    rows: [
      { fuel_type: BATTERY_ELECTRIC_LABEL, category: 'battery electric', vehicles: bev },
      { fuel_type: PLUGIN_HYBRID_LABEL, category: 'plug-in hybrid', vehicles: phev },
    ],
    note: `${ELECTRIC_LABEL_NOTE} plugin_vehicles is the sum of the two. Delaware reports statewide figures in this file; for a county or ZIP breakdown of EVs, ca_dmv_ev_adoption covers California by ZIP.`,
  };
}

const VEHICLE_REBATE_GROUPS: Record<string, string> = {
  vehicle_type: 'vehicle_type',
  county: 'county',
  city: 'city',
  zip: 'zip',
  make: 'make',
  model: 'model',
  model_year: 'year',
  purchase_year: 'date_trunc_y(date_of_purchase)',
};

async function evRebates(args: Record<string, unknown>): Promise<unknown> {
  const groupKey = (govString(args, 'group_by') ?? 'vehicle_type').toLowerCase();
  const groupCol = VEHICLE_REBATE_GROUPS[groupKey];
  if (!groupCol) {
    return govNotFound(
      'unsupported_group_by',
      `Delaware vehicle rebates support group_by of ${Object.keys(VEHICLE_REBATE_GROUPS).join(', ')}.`,
      { supported_group_by: Object.keys(VEHICLE_REBATE_GROUPS) },
    );
  }

  const where: string[] = [];
  const county = govString(args, 'county');
  // Hand-typed county spellings, so match a prefix rather than an exact string.
  if (county) where.push(`upper(county) like '%${soqlEscape(county.toUpperCase())}%'`);
  const make = govString(args, 'make');
  if (make) where.push(`upper(make) like '%${soqlEscape(make.toUpperCase())}%'`);
  const vehicleType = govString(args, 'vehicle_type');
  if (vehicleType) where.push(`upper(vehicle_type) like '%${soqlEscape(vehicleType.toUpperCase())}%'`);
  const purchaseYear = govString(args, 'purchase_year');
  if (purchaseYear) {
    where.push(`date_of_purchase >= '${soqlEscape(purchaseYear)}-01-01' AND date_of_purchase < '${Number(purchaseYear) + 1}-01-01'`);
  }

  const limit = govLimit(args.limit, 25, 200);
  const rows = await soqlRows<Record<string, string>>(
    DOMAIN,
    VEHICLE_REBATE_RESOURCE,
    {
      select: `${groupCol} as grouped, count(1) as awards, sum(rebate_amount) as amount`,
      where: where.length ? where.join(' AND ') : undefined,
      group: groupCol,
      order: 'count(1) DESC',
      limit: 500,
    },
    { userAgent: UA },
  );
  if (!rows.length) {
    return govNotFound(
      'no_matching_awards',
      'No Delaware vehicle-rebate awards matched those filters. Counties are "New Castle", "Kent" and "Sussex"; drop `make` or `purchase_year` to widen, or call with no arguments for every award grouped by vehicle type.',
      { filters_applied: { county, make, vehicle_type: vehicleType, purchase_year: purchaseYear } },
    );
  }

  const canon = (v: string | null) => {
    if (groupKey === 'county') return canonCounty(v);
    if (groupKey === 'vehicle_type') return canonVehicleType(v);
    if (groupKey === 'purchase_year') return v ? v.slice(0, 4) : null;
    return v;
  };
  const merged = mergeGroups(
    rows.map((r) => ({
      key: canon(r.grouped ?? null),
      n: govNumber(r.awards) ?? 0,
      amount: govNumber(r.amount) ?? 0,
    })),
  );
  const shown = merged.slice(0, limit);

  return {
    state: 'DE',
    grain: `Delaware Clean Vehicle Rebate awards by ${groupKey}`,
    as_of: await soqlUpdatedAt(DOMAIN, VEHICLE_REBATE_RESOURCE, { userAgent: UA }),
    source: VEHICLE_REBATE_SOURCE,
    ...(county || make || vehicleType || purchaseYear
      ? { filters_applied: { county, make, vehicle_type: vehicleType, purchase_year: purchaseYear } }
      : {}),
    sum_of_returned_rows: shown.reduce((a, r) => a + r.n, 0),
    rebate_dollars_in_returned_rows: shown.reduce((a, r) => a + (r.amount ?? 0), 0),
    truncated: merged.length > shown.length,
    rows: shown.map((r) => ({ [groupKey]: r.key, awards: r.n, rebate_dollars: r.amount ?? null })),
    note:
      'Rebate amounts are dollars paid by the Delaware Clean Vehicle Rebate Program. County and vehicle-type values were typed by hand upstream ("new Castle", "New Caslte", "BEV") and are folded onto canonical labels here. A handful of purchase dates are transcription errors — one reads 1953 — so a purchase_year filter is safer than reading min/max dates.',
  };
}

const CHARGER_REBATE_GROUPS: Record<string, string> = {
  brand: 'charging_station_brand',
  county: 'county',
  city: 'city',
  zip: 'zip',
  year: 'year',
};

async function chargerRebates(args: Record<string, unknown>): Promise<unknown> {
  const groupKey = (govString(args, 'group_by') ?? 'brand').toLowerCase();
  const groupCol = CHARGER_REBATE_GROUPS[groupKey];
  if (!groupCol) {
    return govNotFound(
      'unsupported_group_by',
      `Delaware charger rebates support group_by of ${Object.keys(CHARGER_REBATE_GROUPS).join(', ')}.`,
      { supported_group_by: Object.keys(CHARGER_REBATE_GROUPS) },
    );
  }

  const where: string[] = [];
  const county = govString(args, 'county');
  if (county) where.push(`upper(county) like '%${soqlEscape(county.toUpperCase())}%'`);
  const brand = govString(args, 'brand');
  if (brand) where.push(`upper(charging_station_brand) like '%${soqlEscape(brand.toUpperCase())}%'`);
  const year = govString(args, 'year');
  if (year) where.push(`year='${soqlEscape(year)}'`);

  const rows = await soqlRows<Record<string, string>>(
    DOMAIN,
    CHARGER_REBATE_RESOURCE,
    {
      select: `${groupCol} as grouped, count(1) as awards, sum(rebate_amount) as amount, avg(rebate_amount) as avg_rebate, avg(cost_of_charging_station) as avg_cost`,
      where: where.length ? where.join(' AND ') : undefined,
      group: groupCol,
      order: 'count(1) DESC',
      limit: 500,
    },
    { userAgent: UA },
  );
  if (!rows.length) {
    return govNotFound(
      'no_matching_awards',
      'No Delaware charging-equipment rebate awards matched those filters. Counties are "New Castle", "Kent" and "Sussex", and award years run 2015 onward; call with no arguments for every award grouped by charger brand.',
      { filters_applied: { county, brand, year } },
    );
  }

  const limit = govLimit(args.limit, 25, 200);
  const label = (v: string | null) => (groupKey === 'county' ? canonCounty(v) : v?.trim() ?? null);
  // Brands are typed by hand: "Juicebox", "JuiceBox" and "Juice Box" are one product, so
  // fold on a case- and space-insensitive key. Socrata returns groups by descending count,
  // so the first spelling seen is the most common one and becomes the label.
  const foldKey = (v: string) => (groupKey === 'brand' ? v.toLowerCase().replace(/[^a-z0-9]/g, '') : v);
  const byKey = new Map<string, { key: string; awards: number; amount: number; cost: number }>();
  for (const r of rows) {
    const key = label(r.grouped ?? null) ?? 'unspecified';
    const lookup = foldKey(key);
    const awards = govNumber(r.awards) ?? 0;
    const cur = byKey.get(lookup) ?? { key, awards: 0, amount: 0, cost: 0 };
    cur.awards += awards;
    cur.amount += govNumber(r.amount) ?? 0;
    cur.cost += (govNumber(r.avg_cost) ?? 0) * awards;
    byKey.set(lookup, cur);
  }
  const merged = [...byKey.values()].sort((a, b) => b.awards - a.awards);
  const shown = merged.slice(0, limit);

  return {
    state: 'DE',
    grain: `Delaware EV charging-equipment rebate awards by ${groupKey}`,
    as_of: await soqlUpdatedAt(DOMAIN, CHARGER_REBATE_RESOURCE, { userAgent: UA }),
    source: CHARGER_REBATE_SOURCE,
    ...(county || brand || year ? { filters_applied: { county, brand, year } } : {}),
    sum_of_returned_rows: shown.reduce((a, r) => a + r.awards, 0),
    rebate_dollars_in_returned_rows: Math.round(shown.reduce((a, r) => a + r.amount, 0) * 100) / 100,
    truncated: merged.length > shown.length,
    rows: shown.map((r) => ({
      [groupKey]: r.key,
      awards: r.awards,
      rebate_dollars: Math.round(r.amount * 100) / 100,
      avg_rebate_dollars: r.awards ? Math.round((r.amount / r.awards) * 100) / 100 : null,
      avg_station_cost_dollars: r.awards ? Math.round((r.cost / r.awards) * 100) / 100 : null,
    })),
    note:
      'These rebates cover the charging station itself, separately from the vehicle rebate in de_dmv_ev_rebates. Awards run from $18.66 for a home cord to $48,816 for a multi-port workplace or public installation in the same file, so an average rebate is pulled well above what a household receives. Brand spellings are hand-typed ("Juicebox", "JuiceBox", "Juice Box") and are folded together here. Two award rows carry a corrupted year of 2081; the real award years run 2015 onward.',
  };
}

const CRASH_GROUPS: Record<string, string> = {
  year: 'year',
  county: 'county_desc',
  weather: 'weather_1_desc',
  light: 'light_cond_desc',
  road_surface: 'road_surface_desc',
  impact: 'impact_desc',
  day_of_week: 'day_of_week_desc',
  crash_class: 'crash_class_desc',
};

/** Y/N flag columns, keyed by the boolean argument that selects them. */
const CRASH_FLAGS: Record<string, string> = {
  alcohol_involved: 'alcohol_involved',
  drug_involved: 'drug_involved',
  pedestrian_involved: 'ped_involved',
  motorcycle_involved: 'mc_involved',
  bicycle_involved: 'bike_involved',
  work_zone: 'work_zone',
};

const CRASH_FIRST_YEAR = 2009;
const CRASH_LAST_YEAR = 2025;

async function crashStats(args: Record<string, unknown>): Promise<unknown> {
  const groupKey = (govString(args, 'group_by') ?? 'year').toLowerCase();
  const groupCol = CRASH_GROUPS[groupKey];
  if (!groupCol) {
    return govNotFound(
      'unsupported_group_by',
      `Delaware crash data supports group_by of ${Object.keys(CRASH_GROUPS).join(', ')}.`,
      { supported_group_by: Object.keys(CRASH_GROUPS) },
    );
  }

  const where: string[] = [];
  const year = govString(args, 'year');
  if (year) {
    if (!/^\d{4}$/.test(year)) {
      return govNotFound('bad_year', `Pass a four-digit crash year between ${CRASH_FIRST_YEAR} and ${CRASH_LAST_YEAR}, e.g. year="2025".`, {
        requested_year: year,
      });
    }
    where.push(`year='${soqlEscape(year)}'`);
  }
  const county = govString(args, 'county');
  if (county) {
    const match = DE_COUNTIES.find((c) => c.toLowerCase().startsWith(county.toLowerCase().slice(0, 4)));
    if (!match) {
      return govNotFound(
        'unknown_county',
        `Delaware has three counties: ${DE_COUNTIES.join(', ')}. Retry with one of them, or omit county for the statewide count.`,
        { requested_county: county, counties: DE_COUNTIES },
      );
    }
    where.push(`county_desc='${soqlEscape(match)}'`);
  }
  const flagsApplied: string[] = [];
  for (const [arg, col] of Object.entries(CRASH_FLAGS)) {
    if (args[arg] === true || String(args[arg]).toLowerCase() === 'true') {
      where.push(`${col}='Y'`);
      flagsApplied.push(arg);
    }
  }

  const limit = govLimit(args.limit, 30, 200);
  const rows = await soqlRows<Record<string, string>>(
    DOMAIN,
    CRASH_RESOURCE,
    {
      select: `${groupCol} as grouped, count(1) as crashes`,
      where: where.length ? where.join(' AND ') : undefined,
      group: groupCol,
      order: groupKey === 'year' ? 'year DESC' : 'count(1) DESC',
      limit,
    },
    { userAgent: UA },
  );
  if (!rows.length) {
    return govNotFound(
      'no_matching_crashes',
      `No Delaware crashes matched those filters. Crash years run ${CRASH_FIRST_YEAR}–${CRASH_LAST_YEAR} and counties are ${DE_COUNTIES.join(', ')}; drop the narrowest filter, or call with no arguments for crashes per year.`,
      { filters_applied: { year, county, flags: flagsApplied } },
    );
  }

  const shaped = rows.map((r) => ({
    [groupKey]: r.grouped ?? 'unspecified',
    crashes: govNumber(r.crashes),
  }));
  return {
    state: 'DE',
    grain: `reported traffic crashes by ${groupKey}${year ? ` for crash year ${year}` : ''}${county ? `, ${county} County` : ', statewide'}`,
    as_of: await soqlUpdatedAt(DOMAIN, CRASH_RESOURCE, { userAgent: UA }),
    source: CRASH_SOURCE,
    covers_crash_years: `${CRASH_FIRST_YEAR}-${CRASH_LAST_YEAR}`,
    ...(where.length ? { filters_applied: { year, county, flags: flagsApplied } } : {}),
    sum_of_returned_rows: shaped.reduce((a, r) => a + (r.crashes ?? 0), 0),
    truncated: shaped.length >= limit,
    rows: shaped,
    note:
      'Every row is a reported crash, whatever its severity — property-damage-only crashes are the largest class, so this is a count of crashes rather than of injuries or deaths. Three records carry no crash year and group as "unspecified".',
  };
}

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  try {
    switch (name) {
      case 'de_dmv_vehicle_registrations': return await vehicleRegistrations(args);
      case 'de_dmv_ev_adoption': return await evAdoption(args);
      case 'de_dmv_ev_rebates': return await evRebates(args);
      case 'de_dmv_charger_rebates': return await chargerRebates(args);
      case 'de_dmv_crash_stats': return await crashStats(args);
      default:
        return govNotFound('unknown_tool', `de-dmv exposes ${tools.map((t) => t.name).join(', ')}.`, { requested_tool: name });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      error: `de-dmv/${name}: ${message}`,
      hint: /timeout|abort/i.test(message)
        ? 'data.delaware.gov timed out. Retry once, and lower `limit` or add a filter to reduce the work upstream.'
        : 'data.delaware.gov refused the request or changed shape. Retry once; if it persists the dataset may have been republished under a new Socrata id.',
    };
  }
}

export default { tools, callTool } satisfies McpToolExport;
export { tools, callTool };
