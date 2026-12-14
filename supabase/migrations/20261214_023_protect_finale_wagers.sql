begin;

alter table public.season_entries
  add column finale_wager_submitted_at timestamptz,
  add column finale_wager_bonus_balance integer;

alter table public.seasons add column finale_finalist_ids bigint[];

update public.seasons season
set finale_finalist_ids = finalists.ids
from (
  select season_id, array_agg(id order by id) as ids
  from public.season_contestants
  where not is_eliminated
  group by season_id
  having count(*) = 5
) finalists
where season.id = finalists.season_id and season.slug = 'survivor-51' and season.status = 'finale';

create function public.record_finale_wager_submission()
returns trigger
language plpgsql set search_path = public
as $$
begin
  new.finale_wager_submitted_at := clock_timestamp();
  new.finale_wager_bonus_balance := new.bonus_points;
  return new;
end;
$$;

create trigger record_finale_wager_submission
before update of final_winner_original_contestant_id, final_wager_points on public.season_entries
for each row when (
  old.final_winner_original_contestant_id is null
  and new.final_winner_original_contestant_id is not null
  and new.final_wager_points > 0
)
execute function public.record_finale_wager_submission();

-- Entry scores and immunity picks remain readable through the usual endpoints.
-- Wager fields are available only through the function below.
revoke select on public.season_entries from public, anon, authenticated;
revoke select (final_winner_original_contestant_id, final_wager_points)
  on public.season_entries from public, anon, authenticated;
grant select (id, season_id, profile_id, player_name, team_name, avatar_url, drafted_team,
  weekly_picks, team_points, bonus_points, manual_points, total_score, final_rank, created_at, archived_at)
  on public.season_entries to authenticated;

create function public.get_season_finale_wagers(p_season_id bigint)
returns table (
  entry_id bigint,
  team_name text,
  avatar_url text,
  final_winner_original_contestant_id bigint,
  final_wager_points integer,
  wager_bonus_balance integer
)
language sql stable security definer set search_path = public
as $$
  select entry.id, entry.team_name, entry.avatar_url, entry.final_winner_original_contestant_id,
    entry.final_wager_points, coalesce(entry.finale_wager_bonus_balance, entry.bonus_points)
  from public.season_entries entry
  join public.seasons season on season.id = entry.season_id
  where entry.season_id = p_season_id
    and auth.uid() is not null
    and entry.team_name is not null
    and (season.status <> 'archived' or entry.final_wager_points > 0)
    and (
      (season.status = 'archived' and season.slug <> 'survivor-51')
      or exists (
        select 1 from public.season_entries viewer
        where viewer.season_id = p_season_id and viewer.profile_id = auth.uid()
          and viewer.final_winner_original_contestant_id is not null
          and viewer.final_wager_points > 0
      )
    )
  -- Wagers placed before submission times were recorded precede new wagers.
  order by (entry.final_winner_original_contestant_id is not null and entry.final_wager_points > 0) desc,
    entry.finale_wager_submitted_at asc nulls first, entry.team_name, entry.id;
$$;

revoke all on function public.get_season_finale_wagers(bigint) from public, anon;
grant execute on function public.get_season_finale_wagers(bigint) to authenticated;

commit;
