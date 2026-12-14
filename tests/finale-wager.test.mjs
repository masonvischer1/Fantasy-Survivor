import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { immunityWeekLabel } from '../src/utils/finale.js'

test('Survivor 51 has two Week 13 immunity labels', () => {
  const season = { slug: 'survivor-51' }
  assert.equal(immunityWeekLabel(season, 12), 'Week 12')
  assert.equal(immunityWeekLabel(season, 13), 'Week 13 (Final 5)')
  assert.equal(immunityWeekLabel(season, '14'), 'Week 13 (Final 4)')
  assert.equal(immunityWeekLabel({ name: 'Survivor 50' }, 14), 'Week 14')
})

test('finale slots and wagers lock independently and settle through score recalculation', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create schema auth;
      create function auth.uid() returns integer language sql as $$
        select current_setting('test.user_id')::integer
      $$;
      create table profiles(id integer, is_admin boolean);
      insert into profiles values (1,false),(2,false),(3,true),(4,false);
      create table seasons(id bigint primary key, slug text, status text,
        episode_count integer, current_week integer, merge_week integer, picks_start_week integer,
        tribes jsonb, updated_at timestamptz);
      insert into seasons values (51,'survivor-51','active',15,12,7,2,'[]',now());
      create table season_contestants(id bigint primary key, season_id bigint, is_eliminated boolean,
        elimination_day integer, jury_votes_received integer);
      insert into season_contestants
        select id, 51, id = 6, 10, 0 from generate_series(1,6) as ids(id);
      create table season_entries(id bigint, season_id bigint, profile_id integer,
        player_name text, team_name text, avatar_url text, drafted_team jsonb,
        weekly_picks jsonb, team_points integer, bonus_points integer, manual_points integer, total_score integer,
        final_winner_original_contestant_id bigint, final_wager_points integer default 0,
        final_rank integer, created_at timestamptz, archived_at timestamptz);
      grant select on season_entries to authenticated;
      insert into season_entries(id, season_id, profile_id, team_name, drafted_team, weekly_picks,
        team_points, bonus_points, manual_points, total_score) values
        (1,51,1,'Zulu','[1]','{"2":"Savu"}',10,3,2,15),
        (2,51,2,'Second','[1]','{"2":"Savu"}',10,3,2,15),
        (4,51,4,'Third','[3]','{}',10,0,2,12);
      create table season_weekly_results(season_id bigint, week integer, phase text, winner_team text,
        winner_original_contestant_id bigint, winner_original_contestant_ids jsonb,
        players_remaining integer, bonus_points_awarded integer, source_updated_at timestamptz,
        unique(season_id,week));
      insert into season_weekly_results(season_id,week,phase,winner_team,bonus_points_awarded)
        values (51,2,'tribal','Savu',3);
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/20261214_022_survivor_51_finale.sql', import.meta.url), 'utf8'))
    const as = id => db.query("select set_config('test.user_id', $1, false)", [String(id)])
    const scores = async () => (await db.query('select bonus_points,total_score from season_entries order by id')).rows
    assert.deepEqual((await db.query('select current_week,episode_count,status from seasons')).rows,
      [{ current_week: 13, episode_count: 14, status: 'finale' }])

    assert.deepEqual((await db.query(`
      select has_column_privilege('authenticated', 'season_entries', 'team_name', 'update') as can_edit_team,
        has_column_privilege('authenticated', 'season_entries', 'final_wager_points', 'update') as can_edit_wager,
        has_column_privilege('authenticated', 'season_entries', 'bonus_points', 'update') as can_edit_balance
    `)).rows, [{ can_edit_team: true, can_edit_wager: false, can_edit_balance: false }])

    await as(1)
    await db.exec("select submit_season_weekly_pick(51,13,'1'), submit_season_weekly_pick(51,14,'2')")
    await assert.rejects(db.exec("select submit_season_weekly_pick(51,15,'1')"), /Invalid week/)
    await assert.rejects(db.exec('select submit_season_finale_wager(51,1,4)'), /available bonus points/)
    await assert.rejects(db.exec('select submit_season_finale_wager(51,6,3)'), /five finalists/)
    await db.exec('select submit_season_finale_wager(51,1,3)')
    await assert.rejects(db.exec('select submit_season_finale_wager(51,2,1)'), /already locked/)
    await assert.rejects(db.exec('select admin_set_season_finale(51,1)'), /Only admins/)

    await db.exec(await readFile(new URL('../supabase/migrations/20261214_023_protect_finale_wagers.sql', import.meta.url), 'utf8'))
    assert.deepEqual((await db.query('select finale_finalist_ids from seasons where id = 51')).rows,
      [{ finale_finalist_ids: [1, 2, 3, 4, 5] }])
    await db.exec('set role authenticated')
    const wagers = async season => (await db.query('select * from get_season_finale_wagers($1)', [season])).rows
    await assert.rejects(db.exec('select final_wager_points from season_entries'), /permission denied/)
    assert.equal((await db.query('select count(bonus_points) from season_entries')).rows[0].count, 3)
    assert.deepEqual((await wagers(51)).map(row => row.entry_id), [1, 2, 4])
    await as(2)
    assert.deepEqual(await wagers(51), [])
    await as(3)
    assert.deepEqual(await wagers(51), [])
    await db.exec('set role anon')
    await assert.rejects(wagers(51), /permission denied/)
    await db.exec('set role authenticated')
    await as(2)
    await db.exec('select submit_season_finale_wager(51,2,2)')
    assert.deepEqual((await wagers(51)).map(row => row.entry_id), [1, 2, 4])
    await db.exec('reset role')
    assert.deepEqual((await db.query(`select id, finale_wager_submitted_at is not null as recorded, finale_wager_bonus_balance as balance
      from season_entries order by id`)).rows, [
      { id: 1, recorded: false, balance: null }, { id: 2, recorded: true, balance: 3 }, { id: 4, recorded: false, balance: null }
    ])
    await as(3)
    await db.exec('select admin_set_season_finale(51,null)')
    await as(4)
    await assert.rejects(db.exec('select submit_season_finale_wager(51,2,1)'), /closed/)
    await assert.rejects(db.exec("select submit_season_weekly_pick(51,14,'2')"), /closed/)
    assert.deepEqual(await scores(), [
      { bonus_points: 3, total_score: 15 }, { bonus_points: 3, total_score: 15 }, { bonus_points: 0, total_score: 12 }
    ])

    await as(3)
    await db.exec(`select admin_set_season_weekly_result(51,13,'individual',null,'[1]',5,5);
      select admin_set_season_weekly_result(51,14,'individual',null,'[2]',4,4);
      select admin_set_season_finale(51,1);
      select recalculate_season_scores(51);
      select admin_set_season_finale(51,1);`)
    assert.deepEqual(await scores(), [
      { bonus_points: 12, total_score: 27 }, { bonus_points: 3, total_score: 13 }, { bonus_points: 0, total_score: 12 }
    ])
    await db.exec('select admin_set_season_finale(51,2)')
    assert.deepEqual(await scores(), [
      { bonus_points: 12, total_score: 21 }, { bonus_points: 3, total_score: 17 }, { bonus_points: 0, total_score: 12 }
    ])
    await db.exec(await readFile(new URL('../supabase/migrations/20261214_024_admin_jury_votes.sql', import.meta.url), 'utf8'))
    await assert.rejects(db.exec('select admin_set_season_jury_votes(51,1,4)'), /record the final 5/i)
    await db.exec('update season_contestants set is_eliminated = true where id in (4,5)')
    await as(2)
    await assert.rejects(db.exec('select admin_set_season_jury_votes(51,1,4)'), /Only admins/)
    await as(3)
    await assert.rejects(db.exec('select admin_set_season_jury_votes(51,4,4)'), /Final 3 castaway/)
    await assert.rejects(db.exec('select admin_set_season_jury_votes(51,1,-1)'), /nonnegative/)
    await db.exec('select admin_set_season_jury_votes(51,1,4)')
    assert.deepEqual(await scores(), [
      { bonus_points: 12, total_score: 25 }, { bonus_points: 3, total_score: 21 }, { bonus_points: 0, total_score: 12 }
    ])
    await db.exec('select admin_set_season_jury_votes(51,1,0)')
    assert.deepEqual(await scores(), [
      { bonus_points: 12, total_score: 21 }, { bonus_points: 3, total_score: 17 }, { bonus_points: 0, total_score: 12 }
    ])
  } finally {
    await db.close()
  }
})
