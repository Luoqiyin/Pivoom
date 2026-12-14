// Count responsive time for opening a platform, never for authorization expiry.
// A delayed timer after sleep is not evidence that the platform failed.
export function awakeTimeout(fn, ms, clock = Date.now) {
  let previous=clock(), remaining=ms, timer
  function arm() {
    timer=setTimeout(()=>{
      const now=clock(), elapsed=now-previous
      previous=now
      if (elapsed>=0 && elapsed<3000) remaining-=elapsed
      if (remaining<=0) fn()
      else arm()
    },Math.min(remaining,1000))
  }
  arm()
  return ()=>clearTimeout(timer)
}
