# calorie counter

A food and weight tracker you talk to. You type "2 chapati and dal", it works
out what that is, shows you the numbers, and you confirm them. Food you have
eaten before does not need the conversation: it comes up as you type, and a
meal you eat often is one tap.

Live: https://calorie-counter-topaz.vercel.app

The point of the project is the middle part. It is a real tool-calling loop,
not one prompt and one answer: the model gets five tools, and its own output
decides whether the loop runs again. Everything else is built around keeping
the numbers that come out of it honest, and around not asking the model at
all when the answer is already in your own table.

Node 20+, one npm dependency (`pg`). No framework, no bundler, no build step.

| | | |
|---|---|---|
| ![](docs/screenshots/00-landing.png) | ![](docs/screenshots/02-chat.png) | ![](docs/screenshots/05-insights.png) |
| What it is, before you sign in | A food it has seen before resolves from your own table, in one call, instantly | A separate pass over the whole log, citing the days it is talking about |

Every screen here is a real run. The food and weight are `npm run seed` demo
data rather than mine; the model's replies are not staged.

## running it

    cp .env.example .env     # paste a Gemini API key
    npm install
    npm run dev              # http://localhost:3000
    npm run log              # same agent, terminal front end
    npm run smoke            # runs the loop against a stub model, no key needed

With `DATABASE_URL` empty it stores everything in JSON files under `data/`,
so you can run it with nothing but a Gemini key. Set `DATABASE_URL` and it
uses Postgres instead; the storage layer is the only thing that changes.

## the loop

`src/agent.js`, about twenty lines of control flow:

```js
for (let step = 0; step < MAX_STEPS; step++) {
  const { text, calls } = await complete({ system, messages: history, tools })
  history.push({ role: 'model', text, calls })
  if (calls.length === 0) return text          // model says it is done
  for (const call of calls) {
    history.push({ role: 'tool', name: call.name, result: await tools[call.name](call.args) })
  }
}
```

The five tools:

| tool | what it does |
|---|---|
| `lookup_food` | your own table first, because your corrections beat any database |
| `search_library` | 8,061 USDA foods, per 100g, measured. Raw ingredients only |
| `save_food` | writes a new food, with the model's estimate, once |
| `log_meal` | proposes a meal. Cannot write |
| `query_history` | "how much protein did I average last week" |

A typical first-time food is two calls and about ten seconds. Through the
chat, a food you have eaten before is one call and under a second, because it
never reaches the model's estimate at all. Through the picker below, it is no
call.

## food you have eaten before skips the agent

The agent earns its keep on food it has never seen. Most logging is not that:
in three weeks of the owner's log, three entries in four were foods logged
before, and every one of them still waited on a rate-limited free model.
So there are three ways in that never call it:

1. **As you type.** Your own foods and saved meals come up, ranked by how
   often you log them, at the amount you usually have ("150 g · your usual").
   Words match in any order, so "boiled egg" finds "egg boiled". A number typed
   first is used ("200g ri" offers 200 g of rice); a large bare number means
   grams, because "150 apple" is not 150 apples. Tap one and it goes on the
   review card; tap another and it joins the same card.
2. **Before you type.** Tapping the box shows your usual foods for this meal,
   from the last 90 days: what you have at breakfast, at breakfast.
3. **Typed in full and sent.** "200g rice and 2 egg boiled" is parsed by
   `src/quicklog.js` against your table with no model. It is deliberately
   timid: if any part does not resolve to a known food with a clear quantity,
   it gives up and the agent runs.

**Saved meals** are a named set of your foods: an oatmeal bowl is yoghurt,
oats, whey, cocoa, banana and honey. One tap puts the whole meal on the review
card at its saved amounts. Changing an amount there changes that day only;
the saved meal stays as it is. A meal can be made from scratch, from a meal
you already logged ("save this breakfast as a meal"), or from a review card.

A saved meal stores names and quantities and nothing else,
`[{"name": "oats", "qty": 30}, ...]`. Every number is read from the food table
when it is used, so correcting a food corrects every meal that holds it.
Logging writes ordinary log rows that do not point back at the meal, so
deleting a meal never touches a day you already logged.

| | | |
|---|---|---|
| ![](docs/screenshots/06-suggest.png) | ![](docs/screenshots/07-saved-meal.png) | ![](docs/screenshots/08-make-meal.png) |
| Your foods and saved meals as you type, at your usual amount | A saved meal on the review card. Edits are for that day only | Making a meal from foods already in your table |

## the rules that keep the numbers honest

These are the actual constraints in the code, and most of them exist because
the obvious version was wrong first.

1. **The model never does arithmetic.** It passes `{name, qty}`. JavaScript
   multiplies the per-unit row from the table. An LLM that is asked for
   `180 * 4` will usually be right, and "usually" is not a nutrition tracker.

2. **`log_meal` cannot write.** It parks a proposal. Committing is a separate
   request that the user triggers by tapping a card, so nothing lands in the
   log that the user did not look at.

3. **Commit recomputes from the database.** Only names and quantities cross
   the network. A tampered client cannot log a thousand fake calories.

4. **`localDate()`, never `toISOString()`.** A food log is entirely
   calendar-day bound, and UTC dates a 07:00 breakfast in Tokyo to yesterday.
   The client sends its own date; the server trusts it only within one day.

5. **Corrections are per-food and forward-only.** Fix the calories on a card
   and that food is right from then on. Days you already logged keep the
   numbers they were logged with, because that is what you actually ate
   against at the time.

6. **The picker is a shortcut, not a second source of truth.** It builds the
   review card in the browser from your table so it appears instantly, but
   commit still recomputes every number on the server, exactly as it does for
   the agent's proposals.

## where a number comes from, in order

1. **Your own table.** Foods you confirmed or corrected. Always checked first.
2. **The USDA library.** 8,061 foods from FoodData Central (SR Legacy +
   Foundation, public domain), per 100g. Raw ingredients: meat, eggs, grains,
   dairy, fruit, vegetables.
3. **The model's estimate.** Only for cooked dishes the library has no row
   for, which is most Indian home cooking. It says what it assumed, in one
   line, and you correct it once.

Rebuild the library with `node src/usda-extract.js <csv dirs>` then
`npm run library:load`.

## layout

    src/agent.js     the loop. The model's output decides if it repeats
    src/llm.js       the only file that names a provider. Swap it to change model
    src/tools.js     the five tools, plus proposal and commit
    src/quicklog.js  parses "200g rice and 2 eggs" against your table, no model
    src/usage.js     how often you log each food, your usual amount, which meal
    src/store.js     JSON files locally, Postgres in production. One interface
    src/auth.js      Google OAuth, signed session cookies, key encryption
    src/insights.js  the one place that is not a loop (see below)
    server.js        one server, same code locally and in production
    api/             one file per route: chat, commit, day, range, body, foods, ...
    public/          installable PWA, a single HTML file, no build step
    cli.js           terminal front end over the same agent
    db/              Postgres schema and migrations, 001-006 (npm run db:migrate)

### four screens

**Log** shows today as one card per meal, and is where food goes in: pick
from your foods and saved meals, or tell the agent. **Trends** is calories per day
with the rolling average. **Body** is weight, a 7-day trend line and progress
against targets. **Insights** reads the whole log and says what to change.

Insights is deliberately *not* a tool loop. Two weeks of totals fit in one
prompt, so a loop would only add round trips on a rate-limited free tier.
Agents are a technique, not a default.

| | | |
|---|---|---|
| ![](docs/screenshots/01-log.png) | ![](docs/screenshots/03-trends.png) | ![](docs/screenshots/04-body.png) |
| Log | Trends | Body |

## accounts and keys

Google sign-in, hand-rolled OAuth 2.0, no auth library. Sessions are
HMAC-signed cookies compared with `timingSafeEqual`.

Each user brings their own Gemini API key, which is what makes the hosted
version free to run. Keys are encrypted at rest with AES-256-GCM, and are
never returned to the browser: the client only ever learns a `hasKey` boolean.
Before a key is saved the server spends one real call on it, so a typo fails
on the setup screen instead of on the user's first meal.

Without Google credentials configured the app runs single-user behind
`APP_PASSCODE`, which is how it started.

## notes from running it in production

A few people use this daily, and most of the recent commits come from that
rather than from new features.

- **A free Render instance sleeps after 15 minutes.** The first open took
  30 to 60 seconds, and one day the instance stopped waking at all. It now
  runs on Vercel's serverless functions in Singapore, beside the database.
- **Vercel's Hobby plan deploys at most 12 functions**, and `api/` has exactly
  12. New endpoints are query modes on an existing file
  (`/api/foods?stats=1`, `/api/foods?kind=meals`) rather than new files.
- **A second tap logged the same meal twice.** The log button now stays locked
  for the whole request, and if a request dies without an answer the card says
  it may have saved instead of inviting a blind retry.
- **Mobile carriers drop connections they consider idle**, sometimes inside a
  minute, and a food the table has never seen leaves the request silent for
  10 to 30 seconds while the agent works. `/api/chat` answers with headers
  immediately and writes a heartbeat line every few seconds; the real payload
  is the last line. A busy connection does not get dropped.
- **The fallback chain is ordered by measured latency, not by model number.**
  It was not, once, and a struggling primary model fell through to the
  slowest option before it reached the fastest one.
- **Connection pooling is most of the database bill.** A fresh TLS connection
  to another continent costs about 800ms, and a 30 second idle timeout meant
  nearly every request paid it. Holding connections for 15 minutes fixed the
  latency and, on a per-compute-hour database plan, cost a month's quota in
  16 days. Both numbers are in `src/store.js`.

## deploying

`DEPLOY.md`. It is Render plus any Postgres; `render.yaml` sets the region,
health check and environment variables. Roughly 30 minutes, most of it in
Google Cloud Console setting up OAuth.

It also runs on Vercel, which is where the live version is. `vercel.json` sets
the Singapore region, serves `public/` and gives the chat route five minutes.
Three things differ from Render: pick the "Other" framework preset (the Node
preset tries to run `server.js` as a server), set the fallback time zone as `APP_TZ`
because Vercel reserves `TZ`, and on Supabase use the transaction pooler on
port 6543. Run `npm run db:migrate` against the database before pushing code
that needs a new table.

## state

Working and in daily use. `ROADMAP.md` has what is deliberately not built
yet and why. Nutrition estimates for cooked dishes are a model's guess, not
measured data, and the app says so rather than pretending otherwise.

MIT licensed.
