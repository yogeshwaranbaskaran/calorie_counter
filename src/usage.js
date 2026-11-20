// How you actually eat each food lately: how often, your usual amount, and
// which meal it tends to land in. This is what lets the picker offer greek
// yoghurt at 150 g first thing in the morning, without asking the agent.
import { getLog, localDate } from './store.js'

const DAYS = 90
const r2 = (n) => Math.round(n * 100) / 100

// Returns { [foodName]: { uses, last, usual_qty, slots: {breakfast: n, ...} } }.
// Only rows logged in the food's CURRENT unit count toward usual_qty: a food
// that moved from "piece" to "g" would otherwise offer 2 g of something.
export async function foodUsage(userId, foods) {
  const to = localDate()
  const from = localDate(new Date(Date.now() - DAYS * 864e5))
  const rows = await getLog(userId, from, to)
  const out = {}
  rows.forEach((r, i) => {
    const food = foods[r.name]
    if (!food) return
    const u = (out[r.name] ??= { uses: 0, last: null, slots: {}, qtys: new Map() })
    u.uses++
    if (!u.last || r.date > u.last) u.last = r.date
    if (r.meal) u.slots[r.meal] = (u.slots[r.meal] ?? 0) + 1
    if (String(r.unit) === String(food.unit) && Number(r.qty) > 0) {
      const q = r2(Number(r.qty))
      const seen = u.qtys.get(q) ?? { n: 0, at: -1 }
      u.qtys.set(q, { n: seen.n + 1, at: i })
    }
  })
  // The usual amount is the one you log most often; a tie goes to whichever
  // you logged most recently (rows arrive ordered by date, then id).
  for (const u of Object.values(out)) {
    let best = null
    for (const [q, s] of u.qtys) if (!best || s.n > best.n || (s.n === best.n && s.at > best.at)) best = { q, ...s }
    u.usual_qty = best?.q ?? null
    delete u.qtys
  }
  return out
}
