begin;

alter table public.seasons
  add column finale_picks_closed boolean not null default false,
  add column finale_winner_id bigint references public.season_contestants(id);

-- Slots 13 and 14 represent the two immunity challenges in episode 13.
update public.seasons
set episode_count = 14, current_week = greatest(13, least(current_week, 14)),
    status = 'finale', updated_at = now()
where slug = 'survivor-51' and status in ('active', 'finale');

-- Keep team setup and profile editing writable. Scores and picks use RPCs.
revoke insert, update on public.season_entries from public, anon, authenticated;
grant insert (season_id, profile_id, player_name, team_name, avatar_url),
      update (season_id, profile_id, player_name, team_name, avatar_url)
  on public.season_entries to authenticated;

create or replace function public.submit_season_weekly_pick(
  p_season_id bigint,
  p_week integer,
  p_pick text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_season public.seasons%rowtype;
  v_entry public.season_entries%rowtype;
  v_phase text;
  v_picks jsonb;
begin
  select * into v_season from public.seasons
  where id = p_season_id and status in ('active', 'finale') for share;
  if not found then raise exception 'Season is not active'; end if;
  if p_week < v_season.picks_start_week then
    raise exception 'Weekly picks begin in Week %', v_season.picks_start_week;
  end if;
  if p_week is null or p_pick is null then raise exception 'Select a pick and week'; end if;
  if p_week < 1 or p_week > v_season.episode_count then raise exception 'Invalid week'; end if;
  if v_season.slug = 'survivor-51' and p_week in (13, 14)
     and (v_season.finale_picks_closed or exists (
       select 1 from public.season_weekly_results where season_id = p_season_id and week = 13
     )) then
    raise exception 'Finale picks are closed';
  end if;
  if exists (select 1 from public.season_weekly_results where season_id = p_season_id and week = p_week) then
    raise exception 'This week is already locked';
  end if;

  v_phase := case when p_week < v_season.merge_week and not (v_season.slug = 'survivor-51' and p_week in (13, 14)) then 'tribal' else 'individual' end;
  if v_phase = 'tribal' then
    if not (v_season.tribes ? p_pick) then raise exception 'Choose a valid tribe'; end if;
  else
    if p_pick !~ '^\d+$' or not exists (
      select 1 from public.season_contestants
      where id = p_pick::bigint and season_id = p_season_id and not is_eliminated
    ) then raise exception 'Choose an active castaway'; end if;
  end if;

  select * into v_entry from public.season_entries
  where season_id = p_season_id and profile_id = auth.uid()
  for update;
  if not found then raise exception 'Season entry not found'; end if;
  if coalesce(v_entry.weekly_picks, '{}'::jsonb) ? p_week::text then
    raise exception 'Your pick is already locked';
  end if;

  v_picks := jsonb_set(coalesce(v_entry.weekly_picks, '{}'::jsonb), array[p_week::text], to_jsonb(p_pick), true);
  update public.season_entries set weekly_picks = v_picks where id = v_entry.id;
  return v_picks;
end;
$$;

create or replace function public.recalculate_season_scores(p_season_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current_day integer;
begin
  v_current_day := (
    select coalesce(max(sc.elimination_day), 0)
    from public.season_contestants sc
    where sc.season_id = p_season_id
  );

  with roster_points as (
    select entry.id as entry_id,
      coalesce(sum(
        case when coalesce(contestant.is_eliminated, false)
          then greatest(coalesce(contestant.elimination_day, 0), 0)
          else greatest(v_current_day, 0)
        end + coalesce(contestant.jury_votes_received, 0)
      ), 0)::integer as points
    from public.season_entries entry
    left join lateral jsonb_array_elements(coalesce(entry.drafted_team, '[]'::jsonb)) pick(value) on true
    left join public.season_contestants contestant
      on contestant.season_id = entry.season_id
     and contestant.id = nullif(coalesce(pick.value->>'id', trim(both '"' from pick.value::text)), '')::bigint
    where entry.season_id = p_season_id
    group by entry.id
  ), bonus_points as (
    select entry.id as entry_id,
      coalesce(sum(
        case
          when result.phase = 'tribal'
           and entry.weekly_picks ->> result.week::text = result.winner_team then coalesce(result.bonus_points_awarded, 3)
          when result.phase = 'individual'
           and exists (
             select 1 from jsonb_array_elements_text(
               coalesce(result.winner_original_contestant_ids,
                 case when result.winner_original_contestant_id is null then '[]'::jsonb
                      else jsonb_build_array(result.winner_original_contestant_id) end)
             ) winner(id)
             where winner.id = entry.weekly_picks ->> result.week::text
           ) then coalesce(result.bonus_points_awarded, result.players_remaining, 0)
          else 0
        end
      ), 0)::integer as points
    from public.season_entries entry
    left join public.season_weekly_results result on result.season_id = entry.season_id
    where entry.season_id = p_season_id
    group by entry.id
  )
  update public.season_entries entry
  set team_points = roster.points,
      bonus_points = bonus.points,
      total_score = roster.points + bonus.points + coalesce(entry.manual_points, 0)
        + case
            when season.finale_winner_id is null or entry.final_winner_original_contestant_id is null then 0
            when entry.final_winner_original_contestant_id = season.finale_winner_id then entry.final_wager_points
            else -entry.final_wager_points
          end
  from roster_points roster
  join bonus_points bonus on bonus.entry_id = roster.entry_id
  join public.seasons season on season.id = p_season_id
  where entry.id = roster.entry_id;
end;
$$;

create or replace function public.admin_set_season_weekly_result(
  p_season_id bigint,
  p_week integer,
  p_phase text,
  p_winner_team text,
  p_winner_contestant_ids jsonb,
  p_players_remaining integer,
  p_bonus_points_awarded integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_primary_winner bigint;
  v_season public.seasons%rowtype;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and coalesce(is_admin, false)) then
    raise exception 'Only admins can set immunity results';
  end if;
  select * into v_season from public.seasons where id = p_season_id and status in ('active', 'finale') for update;
  if not found then raise exception 'Season is not active'; end if;
  if v_season.slug = 'survivor-51' and (p_week is null or p_week > v_season.episode_count) then
    raise exception 'Invalid immunity pick slot';
  end if;
  if v_season.slug = 'survivor-51' and p_week in (13, 14) then
    if p_phase is distinct from 'individual' then raise exception 'Finale immunity is individual'; end if;
    p_players_remaining := case p_week when 13 then 5 else 4 end;
    update public.seasons set finale_picks_closed = true, updated_at = now() where id = p_season_id;
  end if;
  if p_phase not in ('tribal', 'individual') then raise exception 'Invalid phase'; end if;
  if p_phase = 'tribal' and nullif(p_winner_team, '') is null then raise exception 'Select a winning tribe'; end if;
  if p_phase = 'individual' then
    select nullif(value, '')::bigint into v_primary_winner
    from jsonb_array_elements_text(coalesce(p_winner_contestant_ids, '[]'::jsonb)) winner(value) limit 1;
    if v_primary_winner is null then raise exception 'Select at least one winner'; end if;
  end if;

  insert into public.season_weekly_results (
    season_id, week, phase, winner_team, winner_original_contestant_id,
    winner_original_contestant_ids, players_remaining, bonus_points_awarded, source_updated_at
  ) values (
    p_season_id, p_week, p_phase,
    case when p_phase = 'tribal' then p_winner_team end,
    case when p_phase = 'individual' then v_primary_winner end,
    case when p_phase = 'individual' then p_winner_contestant_ids end,
    p_players_remaining,
    case when p_phase = 'tribal' then
      case when p_week >= 5 then 5 else 3 end
    else p_bonus_points_awarded end,
    now()
  ) on conflict (season_id, week) do update set
    phase = excluded.phase,
    winner_team = excluded.winner_team,
    winner_original_contestant_id = excluded.winner_original_contestant_id,
    winner_original_contestant_ids = excluded.winner_original_contestant_ids,
    players_remaining = excluded.players_remaining,
    -- Keep the recorded award when correcting an existing tribal result.
    bonus_points_awarded = case
      when season_weekly_results.phase = 'tribal' and excluded.phase = 'tribal'
        then coalesce(season_weekly_results.bonus_points_awarded, 3)
      else excluded.bonus_points_awarded end,
    source_updated_at = excluded.source_updated_at;

  perform public.recalculate_season_scores(p_season_id);
end;
$$;

create function public.submit_season_finale_wager(p_season_id bigint, p_winner_id bigint, p_points integer)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_season public.seasons%rowtype;
  v_entry public.season_entries%rowtype;
begin
  select * into v_season from public.seasons
  where id = p_season_id and slug = 'survivor-51' and status = 'finale' for share;
  if not found or v_season.finale_picks_closed or v_season.finale_winner_id is not null then
    raise exception 'Finale wagers are closed';
  end if;
  if (select count(*) from public.season_contestants where season_id = p_season_id and not is_eliminated) <> 5
     or not exists (select 1 from public.season_contestants
       where id = p_winner_id and season_id = p_season_id and not is_eliminated) then
    raise exception 'Choose one of the five finalists';
  end if;

  select * into v_entry from public.season_entries
  where season_id = p_season_id and profile_id = auth.uid() and team_name is not null for update;
  if not found then raise exception 'Season entry not found'; end if;
  if v_entry.final_winner_original_contestant_id is not null then
    raise exception 'Your finale wager is already locked';
  end if;
  if p_points is null or p_points < 1 or p_points > v_entry.bonus_points then
    raise exception 'Wager between 1 and % available bonus points', v_entry.bonus_points;
  end if;
  update public.season_entries
  set final_winner_original_contestant_id = p_winner_id, final_wager_points = p_points
  where id = v_entry.id;
end;
$$;

-- A null winner closes submissions without settling wagers.
create function public.admin_set_season_finale(p_season_id bigint, p_winner_id bigint)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and is_admin) then
    raise exception 'Only admins can manage the finale';
  end if;
  perform 1 from public.seasons where id = p_season_id and slug = 'survivor-51' and status = 'finale' for update;
  if not found then raise exception 'Finale unavailable'; end if;
  if p_winner_id is not null and not exists (
    select 1 from public.season_contestants
    where id = p_winner_id and season_id = p_season_id and not is_eliminated
  ) then
    raise exception 'Choose a finalist from this season';
  end if;
  update public.seasons set finale_picks_closed = true,
    finale_winner_id = coalesce(p_winner_id, finale_winner_id), updated_at = now()
  where id = p_season_id;

  if p_winner_id is not null then perform public.recalculate_season_scores(p_season_id); end if;
end;
$$;

revoke all on function public.submit_season_finale_wager(bigint, bigint, integer),
  public.admin_set_season_finale(bigint, bigint) from public, anon;
grant execute on function public.submit_season_finale_wager(bigint, bigint, integer),
  public.admin_set_season_finale(bigint, bigint) to authenticated;

commit;
