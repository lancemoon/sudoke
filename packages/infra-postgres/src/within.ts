/** Waits until `work` has settled, however it does, but no longer than `ms`. Internal module. */
export async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const enough = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))
  await Promise.race([work.then(() => {}, () => {}), enough])
  clearTimeout(timer)
}
