-- A saved meal logged on a day shows as ONE line ("Oats banana brownie,
-- 571 kcal") with its foods folded underneath it.
--
-- Every food is still its own log_entries row, so totals, edits and deletes
-- work exactly as before; the group is only a label shared by the rows that
-- were logged together from one saved meal.
--
-- The day keeps its own copy: group_name is the meal's name AT LOGGING TIME
-- and there is deliberately no foreign key to saved_meals. Renaming or
-- deleting the saved meal never changes a past day, and changing a food on
-- the day (no egg today) never changes the saved meal.
--
-- Nullable columns with no default: adding them is a metadata-only change,
-- so the table is not rewritten. Re-runnable, like every file here.
alter table log_entries add column if not exists group_id   uuid;
alter table log_entries add column if not exists group_name text;

-- Both or neither. "group_name is not null" must be spelled out: a CHECK
-- passes when it evaluates to NULL, and length(NULL) between 1 and 60 is NULL.
alter table log_entries drop constraint if exists log_entries_group_chk;
alter table log_entries add constraint log_entries_group_chk check (
  (group_id is null and group_name is null)
  or (group_id is not null and group_name is not null and length(group_name) between 1 and 60)
);

-- "Remove this whole meal" deletes by (user, group).
create index if not exists log_entries_group_idx
  on log_entries (user_id, group_id) where group_id is not null;
