import { getFoods, getFood, putFood, deleteFood, normalize, getSavedMeals, putSavedMeal, deleteSavedMeal } from '../src/store.js'
import { findSimilar } from '../src/tools.js'
import { foodUsage } from '../src/usage.js'
import { send, requireUser, readBody } from '../src/http.js'

// The personal food table over HTTP, for agents that live outside this app
// (the local Suno worker). Inside the app the Gemini agent reaches the table
// through its tools; this gives an external model the same two moves, with
// the same shapes and the same near-duplicate refusal:
//   GET  /api/foods?names=dosa,sambar   -> { hits, misses }
//   POST /api/foods {name, unit, ...}   -> { saved } | { error: similar_food_already_exists }
//   DELETE /api/foods?name=dal          -> { deleted } - forget a food (its logged rows stay)
//
// The app's own picker uses two more shapes:
//   GET /api/foods?stats=1              -> { foods (each with uses, usual_qty, slots), meals }
//   /api/foods?kind=meals               -> saved meals: GET list, POST create/update, DELETE ?id=
// Saved meals live here rather than in api/meals.js because Vercel's Hobby
// plan allows 12 functions per deployment, and api/ already has 12.
const NUMS = ['grams_per_unit', 'kcal', 'protein_g', 'carbs_g', 'fat_g', 'sugar_g']

export default async function handler(req, res) {
  const who = await requireUser(req, res)
  if (!who) return

  try {
    const q = new URL(req.url, 'http://x').searchParams
    if (q.get('kind') === 'meals') return await savedMeals(req, res, who.userId, q)

    if (req.method === 'GET') {
      const names = (q.get('names') || '').split(',').map((s) => s.trim()).filter(Boolean)
      const all = await getFoods(who.userId)
      if (q.get('stats')) {
        const usage = await foodUsage(who.userId, all)
        return send(res, 200, {
          foods: Object.values(all).map((f) => ({ ...f, uses: 0, ...usage[f.name] })),
          meals: await getSavedMeals(who.userId),
        })
      }
      if (!names.length) return send(res, 200, { foods: Object.values(all) })
      const hits = {}, misses = []
      for (const raw of names) {
        const exact = all[normalize(raw)]
        if (exact) { hits[normalize(raw)] = exact; continue }
        const near = await findSimilar(who.userId, raw, all)
        if (near) hits[near.food.name] = { ...near.food, matched_your_text: raw }
        else misses.push(raw)
      }
      return send(res, 200, { hits, misses })
    }

    if (req.method === 'POST') {
      const body = await readBody(req)
      if (!body.name || !body.unit) return send(res, 400, { error: 'name and unit required' })
      const bad = NUMS.filter((k) => !Number.isFinite(Number(body[k])))
      if (bad.length) return send(res, 400, { error: `missing or non-numeric: ${bad.join(', ')}` })

      const all = await getFoods(who.userId)
      const near = all[normalize(body.name)] ? null : await findSimilar(who.userId, body.name, all)
      if (near) {
        return send(res, 409, {
          error: 'similar_food_already_exists', existing: near.food.name,
          detail: `"${body.name}" is the same as "${near.food.name}" which you already have. ` +
            `Use "${near.food.name}" in log_meal, or give a genuinely different food a clearly different name.`,
        })
      }
      const food = { name: body.name.trim(), unit: String(body.unit) }
      for (const k of NUMS) food[k] = Number(body[k])
      await putFood(who.userId, food)
      return send(res, 200, { saved: await getFood(who.userId, body.name) })
    }

    if (req.method === 'DELETE') {
      const name = new URL(req.url, 'http://x').searchParams.get('name')
      if (!name) return send(res, 400, { error: 'name required' })
      return send(res, 200, { deleted: await deleteFood(who.userId, name) })
    }

    return send(res, 405, { error: 'GET, POST or DELETE only' })
  } catch (err) {
    return send(res, 500, { error: String(err.message ?? err) })
  }
}

// A saved meal may only hold foods that are already in your table, with a
// real quantity. Anything new goes through the agent first, which is where
// a food's numbers are looked up and confirmed.
const MAX_ITEMS = 40

async function savedMeals(req, res, userId, q) {
  if (req.method === 'GET') return send(res, 200, { meals: await getSavedMeals(userId) })

  if (req.method === 'DELETE') {
    const id = q.get('id')
    if (!/^\d+$/.test(id ?? '')) return send(res, 400, { error: 'id required' })
    return send(res, 200, { deleted: await deleteSavedMeal(userId, id) })
  }

  if (req.method !== 'POST') return send(res, 405, { error: 'GET, POST or DELETE only' })
  const body = await readBody(req)
  const name = String(body.name ?? '').trim()
  if (!name) return send(res, 400, { error: 'Give the meal a name.' })
  if (name.length > 60) return send(res, 400, { error: 'Keep the name under 60 characters.' })
  if (!Array.isArray(body.items) || !body.items.length) return send(res, 400, { error: 'Add at least one food.' })
  if (body.items.length > MAX_ITEMS) return send(res, 400, { error: `A meal can hold up to ${MAX_ITEMS} foods.` })

  const foods = await getFoods(userId)
  const merged = new Map() // the same food twice is one line with both amounts
  for (const it of body.items) {
    const key = normalize(String(it?.name ?? ''))
    const qty = Number(it?.qty)
    if (!foods[key]) return send(res, 400, { error: `"${it?.name}" is not in your foods.` })
    if (!Number.isFinite(qty) || qty <= 0 || qty > 100000) return send(res, 400, { error: `Check the amount for ${key}.` })
    merged.set(key, Math.round(((merged.get(key) ?? 0) + qty) * 100) / 100)
  }
  const items = [...merged].map(([n, qty]) => ({ name: n, qty }))
  const id = body.id == null ? null : /^\d+$/.test(String(body.id)) ? String(body.id) : undefined
  if (id === undefined) return send(res, 400, { error: 'bad id' })

  const out = await putSavedMeal(userId, { id, name, slot: body.slot ?? null, items })
  if (out.error === 'name_taken') return send(res, 409, { error: `You already have a meal called "${out.existing}".`, code: 'name_taken' })
  if (out.error) return send(res, 404, { error: 'That meal no longer exists.' })
  return send(res, 200, out)
}
