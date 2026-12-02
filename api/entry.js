import { deleteEntry, deleteGroup, updateEntry } from '../src/store.js'
import { send, requireUser, readBody } from '../src/http.js'

// Deleting a mis-logged meal. A tracker you cannot correct is one you stop
// trusting, and then stop opening.
export default async function handler(req, res) {
  const who = await requireUser(req, res)
  if (!who) return
  if (req.method === 'PATCH') {
    const { id, qty, kcal, meal, date } = await readBody(req)
    if (!id) return send(res, 400, { error: 'no id' })
    const row = await updateEntry(who.userId, id, { qty: Number(qty), kcal: Number(kcal), meal, date })
    return row ? send(res, 200, { updated: true, row }) : send(res, 404, { error: 'no such entry' })
  }
  if (req.method !== 'DELETE') return send(res, 405, { error: 'DELETE or PATCH' })

  const params = new URL(req.url, 'http://x').searchParams
  const id = params.get('id'), group = params.get('group')
  // ?group=<uuid> removes a whole saved meal from the day: every row logged with it.
  if (group) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(group)) return send(res, 400, { error: 'bad group' })
    try { return send(res, 200, { deleted: await deleteGroup(who.userId, group) }) }
    catch (err) { return send(res, 500, { error: String(err.message ?? err) }) }
  }
  if (!id) return send(res, 400, { error: 'no id' })

  try {
    return send(res, 200, { deleted: await deleteEntry(who.userId, id) })
  } catch (err) {
    return send(res, 500, { error: String(err.message ?? err) })
  }
}
