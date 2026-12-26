/** Changes that arrive close together become one load, and loads go one after the other. A load drops the one before
 *  it, so while changes keep coming (everyone connecting at the start) each would otherwise be dropped by the next
 *  and nothing would ever be shown. An answer that never comes must not hold back what is new: see `patience`. */
export function oneAtATime(load: () => Promise<unknown>, patience = 5000) {
  let asked = false
  let underWay: Promise<unknown> = Promise.resolve()
  return () => {
    if (asked) return
    asked = true
    queueMicrotask(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([underWay, new Promise((done) => { timer = setTimeout(done, patience) })])
      clearTimeout(timer)
      asked = false
      underWay = load().catch(() => {})
    })
  }
}
