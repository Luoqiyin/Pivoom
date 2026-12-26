// The only source of motion numbers. Springs: response in seconds, damping ratio, mass 1. tokens.css repeats the
// few values CSS needs; motion.test.mjs keeps the two in step.
export const MOTION = {
  duration: { instant: 90, micro: 140, brand: 650, highlight: 1400 },
  easing: { enter: [0.22, 1, 0.36, 1], exit: [0.4, 0, 1, 1] },
  spring: {
    snap: { response: 0.2, dampingRatio: 1 },
    settle: { response: 0.3, dampingRatio: 0.95 },
    space: { response: 0.36, dampingRatio: 1 },
    door: { response: 0.42, dampingRatio: 0.72 },
  },
  distance: { nudge: 8, maxShift: 320 },
  delay: { slowVisible: 400, moveGuard: 300, swingEvery: 3000 },
}

export type SpringName = keyof typeof MOTION.spring
export type DurationName = keyof typeof MOTION.duration
export type MotionProfile = { speedScale: number; dampingScale: number }

/** Per-theme motion personalities, derived strictly from MOTION base springs & durations. */
export const THEME_MOTION_PROFILES: Record<string, MotionProfile> = {
  'liquid-glass': { speedScale: 1.08, dampingScale: 0.9 },
  'paper-ink': { speedScale: 1.0, dampingScale: 1.0 },
  'midnight-slate': { speedScale: 0.88, dampingScale: 1.05 },
  'warm-amber': { speedScale: 1.15, dampingScale: 1.04 },
  'terminal-phosphor': { speedScale: 0.65, dampingScale: 1.12 },
  'editorial-print': { speedScale: 0.9, dampingScale: 1.05 },
  'high-contrast': { speedScale: 0.55, dampingScale: 1.15 },
  'nordic-mist': { speedScale: 0.92, dampingScale: 1.04 },
  'soft-clay': { speedScale: 1.05, dampingScale: 0.85 },
  'sumi-washi': { speedScale: 1.08, dampingScale: 1.02 },
}

/** Resolves a named spring for a theme personality while clamping safe physical bounds. */
export function resolveSpring(name: SpringName, profile: MotionProfile = THEME_MOTION_PROFILES['paper-ink']!) {
  const base = MOTION.spring[name]
  if (name === 'door') return { ...base }
  return {
    response: Number(Math.max(0.12, Math.min(0.45, base.response * profile.speedScale)).toFixed(4)),
    dampingRatio: Number(Math.max(0.78, Math.min(1.15, base.dampingRatio * profile.dampingScale)).toFixed(4)),
  }
}

/** Resolves a named duration for a theme personality (highlight stays long enough to spot). */
export function resolveDuration(name: DurationName, profile: MotionProfile = THEME_MOTION_PROFILES['paper-ink']!): number {
  const base = MOTION.duration[name]
  if (name === 'highlight') return base
  return Math.round(Math.max(45, base * profile.speedScale))
}
