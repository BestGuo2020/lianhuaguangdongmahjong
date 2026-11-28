import { expect, test } from '@playwright/test'
import { LONG_QUICK_CHAT, sendLongQuickChat } from './fixtures/table-interaction'

test('单机横屏可发快捷语、听到预生成语音并向机器人使用道具', async ({ page }) => {
  test.setTimeout(90_000)
  await page.setViewportSize({ width: 844, height: 390 })
  await page.addInitScript(() => localStorage.setItem('lgm_disclaimer_agreed', '1'))
  await page.route('https://gamesvibe.app/sdk/**', route => route.fulfill({ body: '' }))
  await page.route('https://www.googletagmanager.com/**', route => route.fulfill({ body: '' }))
  await page.goto('/', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: /开始东风场/ }).click()
  await expect(page.locator('.hand-rack .mahjong-tile').first()).toBeVisible({ timeout: 45_000 })

  const voice = page.waitForResponse(response => response.url().endsWith('/audio/sounds/chat-hundred-ways.mp3'))
  await sendLongQuickChat(page)
  await expect(page.locator('[data-quick-chat-seat="0"]')).toHaveText(LONG_QUICK_CHAT)
  expect((await voice).ok()).toBe(true)
  await page.locator('.player-seat[data-table-seat="1"] .avatar-button').click()
  const emotes = page.getByRole('dialog', { name: /使用互动道具/ })
  await expect(emotes).toBeInViewport({ ratio: 1 })
  await expect(emotes.locator('[data-emote-choice]')).toHaveCount(6)
  await emotes.getByRole('button', { name: '鸡蛋', exact: true }).click()
  await expect(page.locator('.emote-performance[data-emote="egg"][data-from-seat="0"][data-target-seat="1"]')).toHaveCount(1)
  await expect(page.locator('.player-seat[data-table-seat="1"] .table-emote-hit')).toHaveCount(1)
})

test('触屏单击只选牌，第二次抬起即可出牌', async ({ browser, baseURL }) => {
  test.setTimeout(90_000)
  const context = await browser.newContext({
    baseURL, viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true,
  })
  try {
    await context.addInitScript(() => {
      localStorage.setItem('lgm_disclaimer_agreed', '1')
      window.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest('.hand-rack .mahjong-tile')) {
          event.stopPropagation()
        }
      }, { capture: true })
    })
    const page = await context.newPage()
    await page.route('https://gamesvibe.app/sdk/**', route => route.fulfill({ body: '' }))
    await page.route('https://www.googletagmanager.com/**', route => route.fulfill({ body: '' }))
    await page.goto('/', { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: /开始东风场/ }).tap()
    await expect(page.locator('.table-loading')).toBeHidden({ timeout: 45_000 })
    const hud = page.locator('.game-table-hud')
    const tile = hud.locator('.hand-rack.playable .hand-tile-slot.drawn .mahjong-tile')
    await expect(tile).toBeVisible({ timeout: 30_000 })
    const count = async () => Number((await hud.getAttribute('data-discard-counts'))?.split(',')[0])
    const before = await count()
    await tile.tap()
    await expect(tile).toHaveClass(/\bselected\b/)
    expect(await count()).toBe(before)
    const selected = (await tile.boundingBox())!
    await page.touchscreen.tap(selected.x + selected.width / 2, selected.y + selected.height / 2)
    await expect.poll(count).toBe(before + 1)
  } finally {
    await context.close()
  }
})
