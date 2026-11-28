import type { Page } from '@playwright/test'

export async function stubTableRenderer(page: Page) {
  // Logic and input tests exercise the HUD and engine with a ready table.
  // Browser tests for the 3D table exercise WebGL separately.
  await page.route('**/src/components/MahjongTable3D.vue', route => route.fulfill({
    contentType: 'text/javascript',
    body: `export default {
      emits: ['ready'],
      render() { return null },
      mounted() { this.$emit('ready') },
    }`,
  }))
}

export async function shortenGameTimers(page: Page) {
  await page.evaluate(() => {
    const setTimeout = window.setTimeout.bind(window)
    // Shorten turn and presentation delays while preserving asset fetch deadlines.
    window.setTimeout = (handler, delay = 0, ...args) => (
      setTimeout(handler, delay <= 5_000 ? Math.min(delay, 250) : delay, ...args)
    )
  })
}
