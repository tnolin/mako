/** Waits for stopping loops to finish their current pass, for at most `ms`. */
export async function drain(loops: Promise<void>[], ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  await Promise.race([Promise.all(loops), limit])
  clearTimeout(timer)
}
