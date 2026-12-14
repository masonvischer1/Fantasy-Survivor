import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../supabaseClient'
import siteLogo from '../assets/51/Logo.webp'
import './FinaleWager.css'

const label = castaway => castaway?.display_name || castaway?.name
const castawayPhoto = castaway => castaway?.picture_url || '/fallback.png'
const hasWager = item => item.final_winner_original_contestant_id != null && item.final_wager_points > 0
const signedPoints = points => points > 0 ? `+${points}` : String(points)

async function loadFinale(userId) {
  const { data: season, error } = await supabase.from('seasons')
    .select('id, finale_picks_closed, finale_winner_id, finale_finalist_ids')
    .eq('slug', 'survivor-51').eq('status', 'finale').maybeSingle()
  if (error) throw error
  if (!season) return null

  const [team, cast, account, wagers] = await Promise.all([
    supabase.from('season_entries')
      .select('id, bonus_points, total_score')
      .eq('season_id', season.id).eq('profile_id', userId).single(),
    supabase.from('season_contestants').select('id, name, display_name, picture_url, is_eliminated')
      .eq('season_id', season.id).order('name'),
    supabase.from('profiles').select('is_admin').eq('id', userId).single(),
    supabase.rpc('get_season_finale_wagers', { p_season_id: season.id })
  ])
  const loadError = team.error || cast.error || account.error || wagers.error
  if (loadError) throw loadError
  return { season, entry: team.data, castaways: cast.data, isAdmin: account.data.is_admin, wagers: wagers.data || [] }
}

function LeagueWagers({ wagers, castaways, finalistIds, winner }) {
  const castawaysById = new Map(castaways.map(castaway => [castaway.id, castaway]))
  const pickCounts = new Map()
  const submitted = wagers.filter(hasWager)
  for (const { final_winner_original_contestant_id: id } of submitted) {
    pickCounts.set(id, (pickCounts.get(id) || 0) + 1)
  }
  const chartIds = new Set([...finalistIds, ...pickCounts.keys()])
  const distribution = [...chartIds].map(id => {
    const count = pickCounts.get(id) || 0
    return {
      id,
      pick: castawaysById.get(id),
      count,
      share: count / submitted.length * 100,
      color: `hsl(${(id * 137.508 + 220) % 360} 62% 35%)`
    }
  }).sort((a, b) => b.count - a.count || (label(a.pick) || '').localeCompare(label(b.pick) || ''))

  return (
    <section className="finale-league-wagers" aria-labelledby="finale-league-heading">
      <h2 id="finale-league-heading">League wagers</h2>
      <div className="finale-pick-chart" role="group" aria-label="Winner picks by castaway">
        {distribution.map(({ id, pick, share, color }) => (
          <div key={id} className="finale-chart-pick" style={{ '--castaway-color': color }}>
            <img src={castawayPhoto(pick)} alt="" />
            <span>{label(pick) || 'Unknown castaway'}</span>
            <strong>{Math.round(share)}<small>%</small></strong>
          </div>
        ))}
      </div>
      <div className="finale-league-list">
        {wagers.map(item => {
          const submitted = hasWager(item)
          const pick = castawaysById.get(item.final_winner_original_contestant_id)
          const teamName = item.team_name || 'Unnamed team'
          const won = winner?.id === pick?.id
          const points = item.final_wager_points
          return (
            <Link key={item.entry_id} className="finale-league-card" to={`/teams/${item.entry_id}`}>
              <div className="weekly-pick-team">
                {item.avatar_url ? <img src={item.avatar_url} alt="" />
                  : <span className="weekly-pick-avatar-placeholder" aria-hidden="true">{teamName[0]}</span>}
                <strong>{teamName}</strong>
              </div>
              {submitted ? <>
                <div className="finale-league-pick">
                  <img className="finale-league-photo" src={castawayPhoto(pick)} alt="" loading="lazy" />
                  <strong>{label(pick) || 'Unknown castaway'}</strong>
                </div>
                <div className="finale-league-card-details">
                  <div className="finale-league-points">
                    <strong>{points}</strong>
                    <span> / {item.wager_bonus_balance}</span>
                    <span className="finale-league-points-label">bonus points</span>
                  </div>
                  {winner && <span className={won ? 'finale-wager-won' : 'finale-wager-lost'}>
                    {signedPoints(won ? points : -points)} to total score
                  </span>}
                </div>
              </> : <span className="finale-league-pending">No wager yet</span>}
            </Link>
          )
        })}
      </div>
    </section>
  )
}

export default function FinaleWager({ userId }) {
  const [data, setData] = useState(undefined)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [pickedId, setPickedId] = useState(null)
  const [wager, setWager] = useState(0)
  const [adminWinner, setAdminWinner] = useState('')

  useEffect(() => {
    let ignore = false
    loadFinale(userId).then(
      result => { if (!ignore) setData(result) },
      failure => { if (!ignore) setError(failure.message) }
    )
    return () => { ignore = true }
  }, [userId])

  const { season, entry, castaways = [], isAdmin, wagers = [] } = data || {}
  const finalists = castaways.filter(castaway => !castaway.is_eliminated)
  const winner = castaways.find(castaway => castaway.id === season?.finale_winner_id)
  const ownWager = wagers.find(item => item.entry_id === entry?.id && hasWager(item))
  const savedPickId = ownWager?.final_winner_original_contestant_id
  const savedPick = castaways.find(castaway => castaway.id === savedPickId)
  const bonus = Math.max(0, entry?.bonus_points || 0)
  const closed = season?.finale_picks_closed || !!winner
  const validWager = finalists.some(castaway => castaway.id === pickedId)
    && Number.isInteger(wager) && wager >= 1 && wager <= bonus
  const adjustment = savedPickId === winner?.id ? ownWager?.final_wager_points : -ownWager?.final_wager_points

  async function save(action, payload) {
    setSaving(true)
    setError('')
    try {
      const { error: saveError } = await supabase.rpc(action, { p_season_id: season.id, ...payload })
      if (saveError) throw saveError
      setData(await loadFinale(userId))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setSaving(false)
    }
  }

  function submitWager(event) {
    event.preventDefault()
    if (!validWager || saving || closed || savedPickId) return
    const pick = label(finalists.find(castaway => castaway.id === pickedId))
    if (window.confirm(`Lock in ${wager} bonus points on ${pick}?`)) {
      void save('submit_season_finale_wager', { p_winner_id: pickedId, p_points: wager })
    }
  }

  function saveFinale(winnerId) {
    const name = label(finalists.find(castaway => castaway.id === winnerId))
    if (window.confirm(name ? `Record ${name} as the season winner and settle wagers?` : 'Close submissions for both finale immunity picks and the wager?')) {
      void save('admin_set_season_finale', { p_winner_id: winnerId })
    }
  }

  return (
    <main className="finale-wager">
      <header>
        <img className="finale-logo" src={siteLogo} alt="Survivor Draft" />
        <h1>Finale Wager</h1>
        <Link className="finale-link" to="/weekly-picks"><span aria-hidden="true">←</span> Weekly Picks</Link>
      </header>
      {error && <p className="finale-panel" role="alert">{error}</p>}
      {data === undefined && !error && <p className="finale-panel" role="status">Loading finale wager…</p>}
      {data === null && <p className="finale-panel">Finale wagers are unavailable.</p>}
      {entry && <>
        <section className="finale-panel">
          <div className="finale-balances">
            <span><strong>{bonus}</strong> Available bonus points</span>
            <span><strong>{entry.total_score}</strong> Total score</span>
          </div>
          <p>Pick the season winner and wager your bonus points. A correct pick adds your wager to your total score. An incorrect pick subtracts it.</p>
          {winner && <p><strong>Season winner</strong> · {label(winner)}</p>}
          {savedPickId ? (
            <p role="status"><strong>Wager locked</strong> · {label(savedPick)} for {ownWager.final_wager_points} bonus points
              {winner && ` · ${signedPoints(adjustment)} to your total score`}
            </p>
          ) : closed ? <p>Wager submissions are closed.</p>
            : finalists.length !== 5 ? <p>Wagers open when the final five are confirmed.</p>
            : bonus === 0 ? <p>You need at least one bonus point to place a wager.</p>
            : <form onSubmit={submitWager}>
              <fieldset disabled={saving}>
                <legend>Pick the winner</legend>
                <div className="finale-castaways">
                  {finalists.map(castaway => (
                    <label key={castaway.id}>
                      <input type="radio" name="winner" checked={pickedId === castaway.id}
                        onChange={() => setPickedId(castaway.id)} required />
                      {castaway.picture_url && <img src={castaway.picture_url} alt="" />}
                      <strong>{label(castaway)}</strong>
                    </label>
                  ))}
                </div>
                <div className="finale-wager-amount">
                  <div className="finale-wager-amount-label">
                    <label htmlFor="finale-wager-points">Bonus points to wager</label>
                    <output htmlFor="finale-wager-points"><strong>{wager}</strong> / {bonus}</output>
                  </div>
                  <div className="finale-wager-slider">
                    <button type="button" aria-label="Decrease wager by one point" disabled={wager === 0}
                      onClick={() => setWager(points => Math.max(0, points - 1))}>−</button>
                    <input id="finale-wager-points" type="range" min="0" max={bonus} step="1" value={wager}
                      style={{ '--wager-fill': `${wager / bonus * 100}%` }}
                      onChange={event => setWager(event.target.valueAsNumber)} />
                    <button type="button" aria-label="Increase wager by one point" disabled={wager >= bonus}
                      onClick={() => setWager(points => Math.min(bonus, points + 1))}>+</button>
                  </div>
                </div>
                <button className="finale-submit" disabled={!validWager || saving}>
                  {saving ? 'Saving…' : 'Lock in wager'}
                </button>
              </fieldset>
            </form>}
        </section>
        {ownWager && <LeagueWagers wagers={wagers} castaways={castaways}
          finalistIds={season.finale_finalist_ids ?? finalists.map(castaway => castaway.id)} winner={winner} />}
        {isAdmin && <section className="finale-panel">
          <h2>Manage finale</h2>
          {!closed && <button disabled={saving} onClick={() => saveFinale(null)}>Close finale picks and wagers</button>}
          <label className="finale-amount">Season winner
            <select value={adminWinner} onChange={event => setAdminWinner(event.target.value)} disabled={saving}>
              <option value="">Select winner</option>
              {finalists.map(castaway => <option key={castaway.id} value={castaway.id}>{label(castaway)}</option>)}
            </select>
          </label>
          <button disabled={!adminWinner || saving} onClick={() => saveFinale(Number(adminWinner))}>
            Save winner and recalculate scores
          </button>
        </section>}
      </>}
    </main>
  )
}
