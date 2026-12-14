begin;

create function public.admin_set_season_jury_votes(
  p_season_id bigint, p_contestant_id bigint, p_votes integer
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and is_admin) then
    raise exception 'Only admins can record jury votes';
  end if;
  if p_votes is null or p_votes < 0 then
    raise exception 'Enter a nonnegative whole number of jury votes';
  end if;

  perform 1 from public.seasons
  where id = p_season_id and slug = 'survivor-51' and status = 'finale'
  for update;
  if not found then raise exception 'Season finale is unavailable'; end if;

  if (select count(*) from public.season_contestants
      where season_id = p_season_id and not is_eliminated) <> 3 then
    raise exception 'Record the Final 5 and Final 4 eliminations before entering jury votes';
  end if;

  update public.season_contestants
  set jury_votes_received = p_votes
  where id = p_contestant_id and season_id = p_season_id and not is_eliminated;
  if not found then raise exception 'Jury votes can only be recorded for a Final 3 castaway'; end if;

  perform public.recalculate_season_scores(p_season_id);
end;
$$;

revoke all on function public.admin_set_season_jury_votes(bigint, bigint, integer) from public, anon;
grant execute on function public.admin_set_season_jury_votes(bigint, bigint, integer) to authenticated;

commit;
