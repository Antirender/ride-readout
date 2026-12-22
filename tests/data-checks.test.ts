import { describe, expect, test } from 'vitest'
import { analyze } from '../src/lib/analyze'
import { sortDrop, type DroppedFile } from '../src/lib/dropped'
import { parseGpx } from '../src/lib/parseGpx'
import { buildReadout, defaultComparison } from '../src/lib/readout'
import type { Ride, Settings } from '../src/lib/types'

const settings: Settings = { units: 'km', age: 29, maxHr: null, trimEnds: true }
const row = (r: ReturnType<typeof buildReadout>, key: string) => r.rows.find((x) => x.key === key)!

type Leg = { seconds: number; kmh: number; ele?: number }

/** A ride due north, one point a second, built from legs of steady speed. */
function ride(legs: Leg[], id = 'test'): Ride {
  const start = Date.UTC(2026, 9, 14, 19, 26, 0)
  let body = ''
  let metres = 0
  let s = 0
  for (const leg of legs) {
    for (let k = 0; k < leg.seconds; k++, s++) {
      metres += leg.kmh / 3.6
      const lat = 43.45 + metres / 111_195
      body += `<trkpt lat="${lat.toFixed(7)}" lon="-79.68"><ele>${(leg.ele ?? 90).toFixed(1)}</ele><time>${new Date(start + s * 1000).toISOString()}</time></trkpt>\n`
    }
  }
  const parsed = parseGpx(`<?xml version="1.0"?><gpx version="1.1"><trk><trkseg>${body}</trkseg></trk></gpx>`)
  return { id, fileName: `${id}.gpx`, source: 'gpx', startTime: parsed.startTime, addedAt: 0, track: parsed.track, device: {} }
}

const read = (r: Ride, prev: Ride | null = null) =>
  buildReadout({ ride: r, analysis: analyze(r) }, prev ? { ride: prev, analysis: analyze(prev) } : null, settings)

describe('speeds a bike cannot produce', () => {
  test('a sudden jump is flagged as GPS error and kept out of Fastest', () => {
    const r = ride([{ seconds: 600, kmh: 20 }, { seconds: 4, kmh: 85 }, { seconds: 300, kmh: 20 }, { seconds: 60, kmh: 30 }, { seconds: 300, kmh: 20 }])
    const a = analyze(r)
    expect(a.issues.map((i) => i.kind)).toContain('speed-glitch')
    expect(a.inVehicle).toBe(false)
    expect(Math.round(a.fastest!.ms * 3.6)).toBe(30)
    const out = read(r)
    expect(row(out, 'check').text).toContain('GPS error')
    expect(row(out, 'fastest').text).toContain('30 km/h')
  })

  test('minutes at motorway speed read as a vehicle: no Fastest, no verdict', () => {
    // Speeds up gently, the way a car does, so it is not mistaken for a GPS jump.
    const ramp = (from: number, to: number): Leg[] => Array.from({ length: 12 }, (_, i) => ({ seconds: 4, kmh: from + ((to - from) * (i + 1)) / 12 }))
    const r = ride([{ seconds: 600, kmh: 18 }, ...ramp(18, 95), { seconds: 120, kmh: 95 }, ...ramp(95, 18), { seconds: 600, kmh: 18 }])
    const a = analyze(r)
    const fast = a.issues.find((i) => i.kind === 'too-fast')
    expect(fast && fast.kind === 'too-fast' && fast.vehicle).toBe(true)
    expect(a.fastest).toBeNull()
    const steady = ride([{ seconds: 1500, kmh: 18 }], 'steady')
    const out = read(r, steady)
    expect(out.summary).toContain('too fast to be all cycling')
    expect(row(out, 'fastest').text).toContain('Not named')
    expect(row(out, 'check').text).toContain('car, bus or train')
    expect(row(out, 'compare').text).toContain("won't read anything into the difference")
  })

  test('a whole recording averaging 41 km/h is flagged even if it never tops 70', () => {
    const r = ride([{ seconds: 30, kmh: 15 }, { seconds: 30, kmh: 30 }, { seconds: 3000, kmh: 41 }])
    const a = analyze(r)
    expect(a.issues.map((i) => i.kind)).toContain('fast-average')
    expect(a.inVehicle).toBe(true)
    expect(row(read(r), 'check').text).toContain('averages 41 km/h')
  })

  test('an ordinary ride is left alone', () => {
    const a = analyze(ride([{ seconds: 900, kmh: 18 }, { seconds: 120, kmh: 45 }, { seconds: 900, kmh: 22 }]))
    expect(a.issues).toEqual([])
    expect(Math.round(a.fastest!.ms * 3.6)).toBe(45)
  })
})

describe('time standing still', () => {
  test('waiting before setting off is not a stop', () => {
    const r = ride([{ seconds: 180, kmh: 0 }, { seconds: 1200, kmh: 20 }])
    const a = analyze(r)
    expect(a.stops).toHaveLength(0)
    expect(Math.abs(a.startWaitS - 180)).toBeLessThan(15)
    const out = read(r)
    expect(out.summary).toContain('no stops once you got going')
    expect(row(out, 'stops').text).toContain('You waited 3 minutes at the start')
  })

  test('one sit that is most of the file is a recording left running, said once', () => {
    const r = ride([{ seconds: 300, kmh: 18 }, { seconds: 3900, kmh: 0 }, { seconds: 300, kmh: 18 }])
    const a = analyze(r)
    expect(a.stops).toHaveLength(0)
    expect(a.leftRunning).not.toBeNull()
    const out = read(r)
    expect(out.summary).toContain('left running')
    expect(out.summary).not.toContain('stop at')
    expect(row(out, 'stops').text).toContain('not a stop')
  })

  test('two stops at the same marker read "around km 5", not "between km 5 and 5"', () => {
    const r = ride([{ seconds: 1800, kmh: 20 }, { seconds: 120, kmh: 0 }, { seconds: 60, kmh: 18 }, { seconds: 120, kmh: 0 }, { seconds: 1800, kmh: 20 }])
    const out = read(r)
    expect(analyze(r).stops).toHaveLength(2)
    expect(row(out, 'stops').text).toContain('all around km 10')
    expect(out.summary).toContain('around km 10')
  })
})

describe('elevation that is not there', () => {
  test('a run of exactly 0 m is a gap, not a cliff', () => {
    const r = ride([{ seconds: 180, kmh: 18, ele: 0 }, { seconds: 1500, kmh: 18, ele: 150 }])
    const a = analyze(r)
    expect(a.minEle).toBeGreaterThan(140)
    expect(a.gainM).toBeLessThan(5)
    expect(a.climbs).toHaveLength(0)
    expect(row(read(r), 'check').text).toContain('exactly 0 m')
  })
})

describe('what was dropped', () => {
  const f = (path: string): DroppedFile => ({ path, file: new File(['x'], path.split('/').pop()!) })

  test('an unzipped Apple Health export is recognised by its workout-routes folder', () => {
    const sorted = sortDrop([
      f('apple_health_export/export.xml'),
      f('apple_health_export/export_cda.xml'),
      f('apple_health_export/workout-routes/route_2024-08-09_11.54pm.gpx'),
      f('apple_health_export/workout-routes/route_2024-08-06_12.59am.gpx'),
      f('apple_health_export/csv/other.xml'),
    ])
    expect(sorted.apple?.name).toBe('apple_health_export')
    expect(sorted.apple?.files.map((x) => x.path).sort()).toEqual([
      'apple_health_export/export.xml',
      'apple_health_export/workout-routes/route_2024-08-06_12.59am.gpx',
      'apple_health_export/workout-routes/route_2024-08-09_11.54pm.gpx',
    ])
    expect(sorted.rides).toHaveLength(0)
    expect(sorted.problems).toHaveLength(0)
  })

  test('loose files, zips and a plain folder of rides are told apart', () => {
    const sorted = sortDrop([f('a.fit'), f('export.zip'), f('rides/b.gpx'), f('rides/notes.xml')])
    expect(sorted.apple).toBeNull()
    expect(sorted.zips).toHaveLength(1)
    expect(sorted.rides.map((x) => x.name).sort()).toEqual(['a.fit', 'b.gpx'])
  })

  test('a folder with nothing readable says so', () => {
    expect(sortDrop([f('photos/readme.xml')]).problems[0]).toContain("couldn't find a ride")
  })
})

describe('which ride to compare with', () => {
  const at = (r: Ride, daysAgo: number, id: string): Ride => {
    const shift = Date.UTC(2026, 9, 14) - daysAgo * 86_400_000 - r.startTime!
    const time = r.track.time!.map((t) => t + shift)
    return { ...r, id, startTime: r.startTime! + shift, track: { ...r.track, time } }
  }
  const subject = (r: Ride) => ({ ride: r, analysis: analyze(r) })

  test('skips a recording that was not on a bike and a very different ride', () => {
    const today = at(ride([{ seconds: 1500, kmh: 18 }]), 0, 'today')
    const car = at(ride([{ seconds: 30, kmh: 15 }, { seconds: 3000, kmh: 41 }]), 1, 'car')
    const longOne = at(ride([{ seconds: 9000, kmh: 18 }]), 2, 'long')
    const similar = at(ride([{ seconds: 1600, kmh: 17 }]), 5, 'similar')
    const pick = defaultComparison(subject(today), [car, longOne, similar].map(subject))
    expect(pick?.ride.id).toBe('similar')
  })

  test('falls back to the latest usable ride when none is alike', () => {
    const today = at(ride([{ seconds: 1500, kmh: 18 }]), 0, 'today')
    const longOne = at(ride([{ seconds: 9000, kmh: 18 }]), 2, 'long')
    const longer = at(ride([{ seconds: 12000, kmh: 18 }]), 4, 'longer')
    expect(defaultComparison(subject(today), [longer, longOne].map(subject))?.ride.id).toBe('long')
  })

  test('sample rides and real rides are never compared', () => {
    const today = at(ride([{ seconds: 1500, kmh: 18 }]), 0, 'today')
    const sample = { ...at(ride([{ seconds: 1500, kmh: 18 }]), 1, 'sample'), source: 'sample' as const }
    expect(defaultComparison(subject(today), [subject(sample)])).toBeNull()
  })
})
