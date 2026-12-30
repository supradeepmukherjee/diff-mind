import * as React from "react"

const MOBILE_BREAKPOINT = 768

const mobileQuery = `(max-width: ${MOBILE_BREAKPOINT - 1}px)`

function subscribe(notify: () => void) {
  const media = window.matchMedia(mobileQuery)
  media.addEventListener("change", notify)
  return () => media.removeEventListener("change", notify)
}

export function useIsMobile() {
  return React.useSyncExternalStore(
    subscribe,
    () => window.matchMedia(mobileQuery).matches,
    () => false
  )
}
