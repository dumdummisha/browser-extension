// The longest delay a timer takes: setTimeout holds its delay as a signed 32-bit integer of milliseconds (the HTML
// timers algorithm and Node's timers alike); Node runs a longer one after 1 ms, and a browser wraps it.
export const TIMER_MAX_DELAY_MS = 2_147_483_647

// Runs onDeadline once the clock reaches deadline, in milliseconds since the epoch, always after the current turn. A
// deadline further away than TIMER_MAX_DELAY_MS is waited for in steps no longer than that, the clock checked at each
// wake, so a long deadline means what it says. The returned function clears the timer, wherever it stands.
export const armDeadline = (deadline: number, onDeadline: () => void): (() => void) => {
  const timer: { current: ReturnType<typeof setTimeout> | undefined } = { current: undefined }

  const arm = (): void => {
    timer.current = setTimeout(wake, Math.min(Math.max(deadline - Date.now(), 0), TIMER_MAX_DELAY_MS))
  }

  const wake = (): void => {
    if (Date.now() >= deadline) {
      onDeadline()
    } else {
      arm()
    }
  }

  arm()

  return () => clearTimeout(timer.current)
}
