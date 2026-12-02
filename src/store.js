// Two backends, one interface. Local dev uses JSON files; production uses
// Postgres (Neon). Nothing above this file knows which is running.
//
// A food row is FLAT and stored PER SINGLE UNIT:
//   { name, unit, grams_per_unit, kcal, protein_g, carbs_g, fat_g, sugar_g }
// For unit "g" / "ml" the values are per 100 - see basisOf() in tools.js.
import { readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// The server's own zone is only the FALLBACK: each request carries the phone's
// zone (see zoneOf in http.js), and localDate/localHour read the clock there.
// Vercel reserves TZ as an env var name, so there it is set as APP_TZ and
// applied here; Node picks up a TZ change at runtime.
if (process.env.APP_TZ) process.env.TZ = process.env.APP_TZ

const DB_URL = process.env.DATABASE_URL
const remote = Boolean(DB_URL)

// "2 Dosa " and "dosa" must land on the same row.
export const normalize = (name) => name.trim().toLowerCase().replace(/\s+/g, ' ')

export const MEALS = ['breakfast', 'lunch', 'dinner', 'snack']

// toISOString() is UTC, which in JST dates anything before 09:00 to yesterday.
// A food log is entirely calendar-day-bound, so that bug would be constant.
// `tz` is the user's IANA zone. Without it, the server's zone is used. One
// server serves a user in Japan and one in India, 3.5 hours apart, so the
// server's clock alone put an Indian lunch at 16:30 and called it dinner.
const partsIn = (d, tz, opts) => Object.fromEntries(
  new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }).formatToParts(d).map((p) => [p.type, p.value]))

export function localDate(d = new Date(), tz) {
  if (tz) {
    const p = partsIn(d, tz, { year: 'numeric', month: '2-digit', day: '2-digit' })
    return `${p.year}-${p.month}-${p.day}`
  }
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function localHour(d = new Date(), tz) {
  return tz ? Number(partsIn(d, tz, { hour: 'numeric', hourCycle: 'h23' }).hour) : d.getHours()
}

/* ---------------------------------------------------------------- postgres */

let poolPromise = null
// Imported lazily so local development needs no database driver at all and the
// JSON path stays dependency-free.
// SSL is decided by the `ssl` option below, so sslmode is stripped from the
// URL. Leaving both in place makes pg warn that it currently treats
// sslmode=require as verify-full and will change that in v9 - ambiguity we do
// not need, since the intent is expressed once, here.
function splitUrl(url) {
  try {
    const u = new URL(url)
    const local = ['localhost', '127.0.0.1'].includes(u.hostname)
    const disabled = u.searchParams.get('sslmode') === 'disable'
    for (const k of ['sslmode', 'ssl', 'channel_binding']) u.searchParams.delete(k)
    return { clean: u.toString(), plain: local || disabled }
  } catch {
    return { clean: url, plain: /localhost|127\.0\.0\.1|sslmode=disable/.test(url) }
  }
}

async function pool() {
  poolPromise ??= (async () => {
    const { default: pg } = await import('pg')
    const { clean, plain } = splitUrl(DB_URL)
    return new pg.Pool({
      connectionString: clean,
      // Neon terminates TLS at its proxy with a chain Node does not ship, so
      // verification is off there; a local database over plain TCP has no TLS
      // at all, so do not demand it.
      ssl: plain ? false : { rejectUnauthorized: false },
      max: 3, // a free Render instance serving a few people needs very little
      // A fresh TLS connection to a database on another continent costs
      // ~800ms. With 30s idle, nearly every request paid it. Keep connections
      // for 15 minutes; the /api/health keep-alive ping lands well inside that.
      idleTimeoutMillis: 15 * 60_000,
      keepAlive: true,
    })
  })()
  return poolPromise
}

export const _splitUrl = splitUrl // exported for tests only

const q = async (text, params = []) => (await (await pool()).query(text, params)).rows

// Other modules (auth) need the same pool rather than opening a second one.
export const sql = q
export const usingPostgres = () => remote

// Postgres returns DATE as a JS Date in the server's timezone, which can shift
// the calendar day. Selecting it as text keeps YYYY-MM-DD exactly as stored.
const DAY = `to_char(date, 'YYYY-MM-DD') as date`

// numeric comes back as a string to preserve precision; the app wants numbers.
const num = (r) => {
  const out = {}
  for (const [k, v] of Object.entries(r)) {
    out[k] = v !== null && typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && k !== 'date'
      ? Number(v) : v
  }
  return out
}

/* -------------------------------------------------------------------- json */

const DATA = join(dirname(fileURLToPath(import.meta.url)), '..', 'data')

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(join(DATA, file), 'utf8'))
  } catch {
    return fallback
  }
}
const writeJson = (file, v) => writeFile(join(DATA, file), JSON.stringify(v, null, 2))

/* ------------------------------------------------------------------ public */
//
// Every function takes the owning userId. `user_id is not distinct from $1`
// matches NULL when the id is NULL and compares normally otherwise, so
// single-user mode (no accounts configured, rows with user_id NULL) and
// multi-user mode share one code path instead of two.

export async function getFoods(userId = null) {
  if (!remote) return readJson('foods.json', {})
  const rows = await q('select * from foods where user_id is not distinct from $1', [userId])
  return Object.fromEntries(rows.map(num).map((r) => [r.name, r]))
}

export async function getFood(userId, name) {
  const key = normalize(name)
  if (!remote) return (await getFoods())[key] ?? null
  const rows = await q(
    'select * from foods where user_id is not distinct from $1 and name = $2', [userId, key])
  return rows[0] ? num(rows[0]) : null
}

export async function putFood(userId, food) {
  const row = { ...food, name: normalize(food.name) }
  if (!remote) {
    const foods = await getFoods()
    foods[row.name] = { ...row, confirmed_at: new Date().toISOString() }
    return writeJson('foods.json', foods)
  }
  // Update-then-insert rather than ON CONFLICT: a unique index treats NULLs as
  // distinct, so in single-user mode (user_id NULL) ON CONFLICT never fires and
  // every correction inserted a second row. This form works for both modes.
  const vals = [row.unit, row.grams_per_unit, row.kcal, row.protein_g, row.carbs_g, row.fat_g, row.sugar_g, row.fiber_g ?? 0]
  const updated = await q(
    `update foods set unit=$3, grams_per_unit=$4, kcal=$5, protein_g=$6, carbs_g=$7, fat_g=$8, sugar_g=$9,
       fiber_g=$10, confirmed_at = now()
     where user_id is not distinct from $1 and name = $2 returning id`,
    [userId, row.name, ...vals]
  )
  if (updated.length) return
  await q(
    `insert into foods (user_id, name, unit, grams_per_unit, kcal, protein_g, carbs_g, fat_g, sugar_g, fiber_g, confirmed_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())`,
    [userId, row.name, ...vals]
  )
}

export async function deleteFood(userId, name) {
  const key = normalize(name)
  if (!remote) {
    const foods = await getFoods()
    const had = key in foods
    delete foods[key]
    await writeJson('foods.json', foods)
    return had
  }
  const rows = await q(
    'delete from foods where user_id is not distinct from $1 and name = $2 returning id', [userId, key])
  return rows.length > 0
}

export async function getLog(userId, from, to) {
  if (!remote) {
    const all = await readJson('log.json', [])
    return from ? all.filter((r) => r.date >= from && r.date <= to) : all
  }
  const cols = `id, ${DAY}, meal, name, qty, unit, grams, kcal, protein_g, carbs_g, fat_g, sugar_g, fiber_g, group_id, group_name`
  const rows = from
    ? await q(`select ${cols} from log_entries
               where user_id is not distinct from $1 and date between $2 and $3
               order by date, id`, [userId, from, to])
    : await q(`select ${cols} from log_entries
               where user_id is not distinct from $1 order by date, id`, [userId])
  return rows.map(num)
}

export async function appendLog(userId, entries) {
  if (!remote) {
    const log = await readJson('log.json', [])
    // Postgres gives rows a bigserial id; the JSON backend mints its own so the
    // two behave identically to everything above this file.
    let next = log.reduce((m, r) => Math.max(m, r.id ?? 0), 0)
    log.push(...entries.map((e) => ({ id: ++next, ...e })))
    return writeJson('log.json', log)
  }
  for (const e of entries) {
    await q(
      `insert into log_entries (user_id, date, meal, name, qty, unit, grams, kcal, protein_g, carbs_g, fat_g, sugar_g, fiber_g, group_id, group_name)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [userId, e.date, e.meal ?? null, e.name, e.qty, e.unit, e.grams, e.kcal, e.protein_g, e.carbs_g, e.fat_g, e.sugar_g, e.fiber_g ?? 0,
       e.group_id ?? null, e.group_id ? e.group_name : null]
    )
  }
}

// Edit ONE logged entry, for that day only. Deliberately does not touch the
// foods table: correcting a food says "this is what a mikan is" and applies
// forever; this says "I had less of it that day".
//
// Both edits are plain ratio scaling, so they behave the same whether or not
// the food still exists: a new qty rescales everything, then a new kcal
// rescales the macros again.
export async function updateEntry(userId, id, { qty, kcal, meal, date }) {
  const rows = await getLog(userId)
  const row = rows.find((r) => String(r.id) === String(id))
  if (!row) return null

  const next = { ...row }
  const r1 = (n) => Math.round(n * 10) / 10
  const scale = (f) => {
    next.grams = row.grams == null ? null : r1(row.grams * f)
    next.kcal = Math.round(row.kcal * f)
    for (const k of ['protein_g', 'carbs_g', 'fat_g', 'sugar_g', 'fiber_g']) next[k] = r1((row[k] ?? 0) * f)
  }

  if (Number.isFinite(qty) && qty > 0 && qty !== Number(row.qty)) {
    next.qty = qty
    scale(qty / Number(row.qty || qty))
  }
  if (Number.isFinite(kcal) && kcal >= 0 && Math.round(kcal) !== Math.round(next.kcal)) {
    const f = next.kcal ? kcal / next.kcal : 1
    for (const k of ['protein_g', 'carbs_g', 'fat_g', 'sugar_g', 'fiber_g']) next[k] = r1((next[k] ?? 0) * f)
    next.kcal = Math.round(kcal)
  }

  // Meal and date carry no nutrition, so they are set rather than scaled.
  if (MEALS.includes(meal)) next.meal = meal
  if (/^\d{4}-\d{2}-\d{2}$/.test(date ?? '')) next.date = date
  // A food moved to another meal or day is no longer part of the saved meal
  // it was logged with; it stands on its own there.
  if (next.meal !== row.meal || next.date !== row.date) { next.group_id = null; next.group_name = null }

  if (!remote) {
    const all = await readJson('log.json', [])
    const i = all.findIndex((r) => String(r.id) === String(id))
    if (i < 0) return null
    all[i] = { ...all[i], ...next }
    await writeJson('log.json', all)
    return next
  }
  await q(
    `update log_entries set qty=$3, grams=$4, kcal=$5, protein_g=$6, carbs_g=$7, fat_g=$8, sugar_g=$9,
       meal=$10, date=$11, fiber_g=$12, group_id=$13, group_name=$14
     where id=$1 and user_id is not distinct from $2`,
    [id, userId, next.qty, next.grams, next.kcal, next.protein_g, next.carbs_g, next.fat_g, next.sugar_g,
     next.meal ?? null, next.date, next.fiber_g ?? 0, next.group_id ?? null, next.group_id ? next.group_name : null])
  return next
}

// Move a whole day. Logging after midnight dates the write to the new day, so
// a late write-up of yesterday lands wholesale on the wrong date.
export async function moveDay(userId, from, to) {
  if (!remote) {
    const all = await readJson('log.json', [])
    let n = 0
    for (const r of all) if (r.date === from) { r.date = to; n++ }
    await writeJson('log.json', all)
    return n
  }
  const rows = await q(
    'update log_entries set date=$3 where user_id is not distinct from $1 and date=$2 returning id',
    [userId, from, to])
  return rows.length
}

export async function deleteEntry(userId, id) {
  if (!remote) {
    const log = await readJson('log.json', [])
    const kept = log.filter((r) => String(r.id) !== String(id))
    if (kept.length === log.length) return false
    await writeJson('log.json', kept)
    return true
  }
  // The user_id clause is what stops one account deleting another's entry by
  // guessing an id.
  const rows = await q(
    'delete from log_entries where id = $1 and user_id is not distinct from $2 returning id',
    [id, userId])
  return rows.length > 0
}

// Remove a whole saved meal from a day: every row logged with it.
export async function deleteGroup(userId, groupId) {
  if (!remote) {
    const log = await readJson('log.json', [])
    const kept = log.filter((r) => r.group_id !== groupId)
    if (kept.length === log.length) return 0
    await writeJson('log.json', kept)
    return log.length - kept.length
  }
  const rows = await q(
    'delete from log_entries where group_id = $1 and user_id is not distinct from $2 returning id',
    [groupId, userId])
  return rows.length
}

/* ----------------------------------------------------------------- weight */

export async function getWeights(userId, from, to) {
  if (!remote) {
    const all = await readJson('weights.json', [])
    return (from ? all.filter((w) => w.date >= from && w.date <= to) : all)
      .sort((a, b) => a.date.localeCompare(b.date))
  }
  const cols = `${DAY}, kg`
  const rows = from
    ? await q(`select ${cols} from weights where user_id is not distinct from $1 and date between $2 and $3 order by date`, [userId, from, to])
    : await q(`select ${cols} from weights where user_id is not distinct from $1 order by date`, [userId])
  return rows.map(num)
}

// One reading per day; a second weigh-in the same day replaces the first.
export async function putWeight(userId, date, kg) {
  if (!remote) {
    const all = (await readJson('weights.json', [])).filter((w) => w.date !== date)
    all.push({ date, kg })
    return writeJson('weights.json', all)
  }
  // Same NULL-safe update-then-insert as putFood.
  const upd = await q(
    'update weights set kg = $3 where user_id is not distinct from $1 and date = $2 returning id',
    [userId, date, kg])
  if (!upd.length) await q('insert into weights (user_id, date, kg) values ($1,$2,$3)', [userId, date, kg])
}

// Change a reading's date or value. Identified by its date, because that is
// the key - one weigh-in per day. Moving onto a day that already has one
// replaces it, same as weighing twice in a morning does.
export async function updateWeight(userId, fromDate, { date, kg }) {
  const all = await getWeights(userId)
  const row = all.find((w) => w.date === fromDate)
  if (!row) return null
  const to = /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? date : fromDate
  // Two decimals: the scale reads 77.85 and rounding that to 77.9 throws away
  // precision the trend line can actually use.
  const value = Number.isFinite(kg) && kg >= 20 && kg <= 400 ? Math.round(kg * 100) / 100 : row.kg
  if (to !== fromDate) await deleteWeight(userId, fromDate)
  await putWeight(userId, to, value)
  return { date: to, kg: value }
}

export async function deleteWeight(userId, date) {
  if (!remote) {
    const all = await readJson('weights.json', [])
    const kept = all.filter((w) => w.date !== date)
    await writeJson('weights.json', kept)
    return kept.length !== all.length
  }
  const rows = await q('delete from weights where user_id is not distinct from $1 and date = $2 returning id', [userId, date])
  return rows.length > 0
}

/* ---------------------------------------------------------------- targets */

const TARGET_KEYS = ['target_kcal', 'target_protein_g', 'target_carbs_g', 'target_fat_g', 'target_sugar_g', 'target_fiber_g', 'goal_kg', 'height_cm']

export async function getTargets(userId) {
  if (!remote || userId === null) return readJson('targets.json', {})
  const rows = await q(`select ${TARGET_KEYS.join(', ')} from users where id = $1`, [userId])
  return rows[0] ? num(rows[0]) : {}
}

export async function setTargets(userId, t) {
  const clean = Object.fromEntries(TARGET_KEYS.map((k) => {
    const v = Number(t[k])
    return [k, Number.isFinite(v) && v > 0 ? v : null]
  }))
  if (!remote || userId === null) {
    return writeJson('targets.json', { ...(await readJson('targets.json', {})), ...clean })
  }
  const sets = TARGET_KEYS.map((k, i) => `${k} = $${i + 2}`).join(', ')
  await q(`update users set ${sets} where id = $1`, [userId, ...TARGET_KEYS.map((k) => clean[k])])
  ;(await import('./auth.js')).forgetUser(userId)
}

/* ------------------------------------------------------------ saved meals */
//
// A saved meal is a name plus [{name, qty}] pointing into the foods table.
// Validation (do those foods exist?) is the caller's job; this file only
// stores. The JSON backend is single-user, like the rest of it.

const mealRow = (r) => ({ id: Number(r.id), name: r.name, slot: r.slot ?? null, items: r.items ?? [] })

export async function getSavedMeals(userId) {
  if (!remote) return (await readJson('saved_meals.json', [])).map(mealRow)
  const rows = await q(
    'select id, name, slot, items from saved_meals where user_id is not distinct from $1 order by name', [userId])
  return rows.map(mealRow)
}

// Creates when there is no id, else updates that meal. Two meals with one name
// would be indistinguishable in the picker, so a clash is refused rather than
// silently overwriting - checked here because the unique index cannot see a
// NULL user_id (single-user mode).
export async function putSavedMeal(userId, { id = null, name, slot = null, items }) {
  const row = { name: normalize(name), slot: MEALS.includes(slot) ? slot : null, items }
  const all = await getSavedMeals(userId)
  const clash = all.find((m) => m.name === row.name && String(m.id) !== String(id))
  if (clash) return { error: 'name_taken', existing: clash.name }

  if (!remote) {
    if (id != null) {
      const i = all.findIndex((m) => String(m.id) === String(id))
      if (i < 0) return { error: 'not_found' }
      all[i] = { ...all[i], ...row }
      await writeJson('saved_meals.json', all)
      return { saved: all[i] }
    }
    const saved = { id: all.reduce((m, r) => Math.max(m, r.id), 0) + 1, ...row }
    await writeJson('saved_meals.json', [...all, saved])
    return { saved }
  }
  // jsonb goes over the wire as text: node-postgres would send a JS array as
  // a Postgres array literal, which jsonb rejects.
  const json = JSON.stringify(row.items)
  const rows = id != null
    ? await q(`update saved_meals set name=$3, slot=$4, items=$5::jsonb, updated_at=now()
               where id=$1 and user_id is not distinct from $2 returning id, name, slot, items`,
              [id, userId, row.name, row.slot, json])
    : await q(`insert into saved_meals (user_id, name, slot, items) values ($1,$2,$3,$4::jsonb)
               returning id, name, slot, items`, [userId, row.name, row.slot, json])
  return rows[0] ? { saved: mealRow(rows[0]) } : { error: 'not_found' }
}

export async function deleteSavedMeal(userId, id) {
  if (!remote) {
    const all = await readJson('saved_meals.json', [])
    const kept = all.filter((m) => String(m.id) !== String(id))
    await writeJson('saved_meals.json', kept)
    return kept.length !== all.length
  }
  const rows = await q(
    'delete from saved_meals where id=$1 and user_id is not distinct from $2 returning id', [id, userId])
  return rows.length > 0
}

/* ---------------------------------------------------------------- library */

// Shared reference data (USDA), per 100g. Every query word must appear in the
// name; shortest names first, because in USDA naming the shortest match is
// the plainest form ("Chicken, breast, raw" before the "with added solution"
// variants). Falls back to any-word matching, ranked by words hit, when the
// strict search finds nothing.
export async function searchLibrary(query, limit = 6) {
  const words = String(query).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1)
  if (!words.length) return []
  if (!remote) {
    let rows = []
    try { rows = JSON.parse(await readFile(join(DATA, 'usda.json'), 'utf8')) } catch { return [] }
    const score = (r) => words.filter((w) => r.name.toLowerCase().includes(w)).length
    const strict = rows.filter((r) => score(r) === words.length).sort((a, b) => a.name.length - b.name.length)
    const pool_ = strict.length ? strict : rows.filter((r) => score(r) > 0).sort((a, b) => score(b) - score(a) || a.name.length - b.name.length)
    return pool_.slice(0, limit)
  }
  const cols = 'id, source, name, category, kcal, protein_g, carbs_g, fat_g, sugar_g, fiber_g'
  const strict = await q(
    `select ${cols} from food_library where ${words.map((_, i) => `name ilike $${i + 1}`).join(' and ')}
     order by length(name) limit $${words.length + 1}`,
    [...words.map((w) => `%${w}%`), limit])
  if (strict.length) return strict.map(num)
  const loose = await q(
    `select ${cols}, (${words.map((_, i) => `(name ilike $${i + 1})::int`).join(' + ')}) as hits
     from food_library where ${words.map((_, i) => `name ilike $${i + 1}`).join(' or ')}
     order by hits desc, length(name) limit $${words.length + 1}`,
    [...words.map((w) => `%${w}%`), limit])
  return loose.map(num)
}

export const backend = () => (remote ? 'postgres' : 'json')
