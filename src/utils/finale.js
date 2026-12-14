export function isSurvivor51(season) {
  return season?.slug === 'survivor-51' || season?.name === 'Survivor 51'
}

export function immunityWeekLabel(season, week) {
  if (isSurvivor51(season)) {
    if (Number(week) === 13) return 'Week 13 (Final 5)'
    if (Number(week) === 14) return 'Week 13 (Final 4)'
  }
  return `Week ${week}`
}
