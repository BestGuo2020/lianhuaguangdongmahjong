import type { Page } from '@playwright/test'

export async function shortenGameTimers(page: Page) {
  await page.evaluate(() => {
    const setTimeout = window.setTimeout.bind(window)
    // Shorten turn and presentation delays while preserving asset fetch deadlines.
    window.setTimeout = (handler, delay = 0, ...args) => (
      setTimeout(handler, delay <= 5_000 ? Math.min(delay, 250) : delay, ...args)
    )
  })
}
