-- Saved meals: a named set of foods eaten together ("oatmeal bowl" = yoghurt,
-- oats, whey, cocoa, banana, honey). Logged in one tap, without the agent.
--
-- Only food NAMES and QUANTITIES are stored, as [{"name": "...", "qty": 150}].
-- Every number is read from the foods table when the meal is used, so fixing
-- a food fixes every meal that holds it. Logging writes ordinary log_entries
-- rows; nothing points back here, so deleting a meal never touches history.
create table if not exists saved_meals (
  id         bigserial primary key,
  user_id    bigint references users(id) on delete cascade,
  name       text  not null check (length(name) between 1 and 60),  -- normalized (lowercased), like foods
  slot       text  check (slot in ('breakfast', 'lunch', 'dinner', 'snack')),  -- null = any meal
  items      jsonb not null check (jsonb_typeof(items) = 'array' and jsonb_array_length(items) between 1 and 40),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists saved_meals_user_name on saved_meals (user_id, name);

-- Same as every other table here: RLS on with no policies, so Supabase's
-- public Data API sees nothing. The app connects as the owner, which bypasses
-- RLS.
alter table saved_meals enable row level security;
