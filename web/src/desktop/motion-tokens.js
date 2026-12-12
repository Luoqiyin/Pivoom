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
