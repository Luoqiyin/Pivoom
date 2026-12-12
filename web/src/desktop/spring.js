// Closed-form damped spring. Distance left to the target after t seconds, starting d away with speed v.
export function left({ response, dampingRatio: z }, d, v, t) {
  const w = (2 * Math.PI) / response
  if (z >= 1) return (d + (v + w * d) * t) * Math.exp(-w * t)
  const wd = w * Math.sqrt(1 - z * z)
  return Math.exp(-z * w * t) * (d * Math.cos(wd * t) + ((v + z * w * d) / wd) * Math.sin(wd * t))
}

export const rest = { x: 0, y: 0, s: 1, o: 1 }
const NEAR = { x: 0.3, y: 0.3, s: 0.001, o: 0.005 }
const CHANNELS = Object.keys(rest)
export const atRest = (place) => CHANNELS.every((c) => place[c] === rest[c])

// A run goes from a place and speed to a target; both can be read at any moment, so a new run can take over mid-way.
export class Run {
  constructor(spring, from, speed, to) {
    Object.assign(this, { spring, to: { ...rest, ...to } })
    this.from = { ...this.to, ...from }
    this.speed = { x: 0, y: 0, s: 0, o: 0, ...speed }
    this.end = 1.2
    const still = (t) => CHANNELS.every((c) => Math.abs(left(spring, this.from[c] - this.to[c], this.speed[c], t)) < NEAR[c])
    while (this.end > 0.04 && still(this.end - 0.01)) this.end -= 0.01
  }

  at(t) {
    const place = {}
    const speed = {}
    for (const c of CHANNELS) {
      const ahead = (s) => left(this.spring, this.from[c] - this.to[c], this.speed[c], s)
      place[c] = this.to[c] + ahead(t)
      speed[c] = (ahead(t + 1e-4) - ahead(t)) / 1e-4
    }
    return { place, speed }
  }
}
