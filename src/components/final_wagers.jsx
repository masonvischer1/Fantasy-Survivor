import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { supabase } from '../supabaseClient'
import siteLogo from '../assets/51/Logo.webp'
import './FinaleWager.css'

const label = castaway => castaway?.display_name || castaway?.name
const signedPoints = points => points > 0 ? `+${points}` : String(points)

async function loadFinale(userId) {
  const { data: season, error } = await supabase.from('seasons')
    .select('id, finale_picks_closed, finale_winner_id')
    .eq('slug', 'survivor-51').eq('status', 'finale').maybeSingle()
  if (error) throw error
  if (!season) return null

  const [team, cast, account] = await Promise.all([
    supabase.from('season_entries')
      .select('bonus_points, total_score, final_winner_original_contestant_id, final_wager_points')
      .eq('season_id', season.id).eq('profile_id', userId).single(),
    supabase.from('season_contestants').select('id, name, display_name, picture_url, is_eliminated')
      .eq('season_id', season.id).order('name'),
    supabase.from('profiles').select('is_admin').eq('id', userId).single()
  ])
  const loadError = team.error || cast.error || account.error
  if (loadError) throw loadError
  return { season, entry: team.data, castaways: cast.data, isAdmin: account.data.is_admin }
}

export default function FinaleWager({ userId }) {
  const [data, setData] = useState(undefined)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [pickedId, setPickedId] = useState(null)
  const [amount, setAmount] = useState('')
  const [adminWinner, setAdminWinner] = useState('')

  useEffect(() => {
    let ignore = false
    loadFinale(userId).then(
      result => { if (!ignore) setData(result) },
      failure => { if (!ignore) setError(failure.message) }
    )
    return () => { ignore = true }
  }, [userId])

  const { season, entry, castaways = [], isAdmin } = data || {}
  const finalists = castaways.filter(castaway => !castaway.is_eliminated)
  const winner = castaways.find(castaway => castaway.id === season?.finale_winner_id)
  const savedPickId = entry?.final_winner_original_contestant_id
  const savedPick = castaways.find(castaway => castaway.id === savedPickId)
  const wager = Number(amount)
  const bonus = Math.max(0, entry?.bonus_points || 0)
  const closed = season?.finale_picks_closed || !!winner
  const validWager = finalists.some(castaway => castaway.id === pickedId)
    && Number.isInteger(wager) && wager >= 1 && wager <= bonus
  const adjustment = savedPickId === winner?.id ? entry?.final_wager_points : -entry?.final_wager_points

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
        <Link className="finale-link" to="/weekly-picks">Back to Weekly Picks</Link>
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
            <p role="status"><strong>Wager locked</strong> · {label(savedPick)} for {entry.final_wager_points} bonus points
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
                <label className="finale-amount">
                  Bonus points to wager
                  <input type="number" min="1" max={bonus} step="1" value={amount}
                    onChange={event => setAmount(event.target.value)} required />
                </label>
                <button className="finale-submit" disabled={!validWager || saving}>
                  {saving ? 'Saving…' : 'Lock in wager'}
                </button>
              </fieldset>
            </form>}
        </section>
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
