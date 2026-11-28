import {expect,test} from '@playwright/test'
import { scorePatterns } from '../../src/game/variants/lotus/patterns/score'
test.setTimeout(60_000)
test.use({viewport:{width:1280,height:720}})
test('three winners retain their own patterns and the payer shows the whole payment',async({page})=>{
  await page.goto('/tests/e2e/fixtures/blood-flow.html?count=12&motionScale=3')
  await expect(page.locator('.table-loading')).toHaveCount(0,{timeout:30_000})
  await page.evaluate(()=>(window as any).__appendBloodFlowMultiWin())
  await expect(page.locator('.blood-flow-multi-intro')).toContainText('一炮多响')
  const titleFrame = await page.waitForFunction(() => {
    const titles = Array.from(document.querySelectorAll('[data-title-seat]'), element => ({
      seat: Number(element.getAttribute('data-title-seat')), text: element.textContent,
    }))
    return titles.length === 3 ? titles : null
  })
  const titles = await titleFrame.jsonValue()
  for(const [seat,pattern] of [[1,'清一色'],[2,'大三元'],[3,'十三幺']]){
    expect(titles.find(title => title.seat === seat)?.text).toContain(pattern)
  }
  const paymentFrame = await page.waitForFunction(() => {
    const payments = Array.from(document.querySelectorAll('[data-payment-seat]'), element => ({
      seat: Number(element.getAttribute('data-payment-seat')),
      amount: Number(element.getAttribute('data-payment-amount')),
      winner: element.hasAttribute('data-winner-seat'),
      visible: element.getBoundingClientRect().width > 0,
    }))
    return payments.length === 4 && payments.every(payment => payment.visible) ? payments.sort((a, b) => a.seat - b.seat) : null
  })
  const payments = await paymentFrame.jsonValue()
  expect(payments.map(payment => payment.seat)).toEqual([0, 1, 2, 3])
  expect(payments.map(payment => payment.winner)).toEqual([false, true, true, true])
  const winnerAmounts = (['pure-suit', 'big-three-dragons', 'thirteenOrphans'] as const)
    .map(pattern => scorePatterns([pattern], true, 'discard').paymentPerPayer)
  expect(payments.map(payment => payment.amount)).toEqual([-winnerAmounts.reduce((sum, amount) => sum + amount, 0), ...winnerAmounts])
  await page.screenshot({path:'test-results/blood-flow-different-patterns-three-win.png'})
})
test('kong receipts create one four-seat score cue and never masquerade as a win',async({page})=>{
  await page.goto('/tests/e2e/fixtures/blood-flow.html?count=0&motionScale=3')
  await expect(page.locator('.table-loading')).toHaveCount(0,{timeout:30_000})
  await page.evaluate(()=>(window as any).__appendBloodFlowKong(3))
  // 杠收付只显示金额，不再重复杠种标题（多余信息已移除）。
  await expect(page.locator('[data-payment-seat="3"]')).toHaveAttribute('data-payment-amount','60')
  expect(await page.locator('[data-payment-seat]').evaluateAll(es=>es.sort((a,b)=>Number(a.getAttribute('data-payment-seat'))-Number(b.getAttribute('data-payment-seat'))).map(e=>Number(e.getAttribute('data-payment-amount'))))).toEqual([-20,-20,-20,60])
  await expect(page.locator('.blood-flow-central')).toHaveCount(0)
  await page.evaluate(()=>(window as any).__restoreBloodFlow())
  await expect(page.locator('[data-payment-seat]')).toHaveCount(0)
})
test('a merged cue preserves zero net changes when the same winners also paid',async({page})=>{
  await page.goto('/tests/e2e/fixtures/blood-flow.html?count=0&motionScale=3')
  await expect(page.locator('.table-loading')).toHaveCount(0,{timeout:30_000})
  await page.evaluate(() => (window as any).__appendBloodFlowWin())
  await expect(page.locator('.blood-flow-cue')).toHaveCount(1)
  await page.evaluate(() => { for (const seat of [0, 1, 2, 3]) (window as any).__appendBloodFlowWin(seat) })
  const paymentFrame = await page.waitForFunction(() => {
    const cue = document.querySelector('.blood-flow-cue')
    if (!cue?.getAttribute('data-cue-id')?.includes('|')) return null
    const payments = Array.from(document.querySelectorAll('[data-payment-seat]'), element => ({
      seat: Number(element.getAttribute('data-payment-seat')),
      amount: Number(element.getAttribute('data-payment-amount')),
      text: element.textContent,
    }))
    return payments.length === 4 ? payments.sort((a, b) => a.seat - b.seat) : null
  })
  const payments = await paymentFrame.jsonValue()
  expect(payments[0].text).toContain('合计')
  expect(payments.map(payment => payment.seat)).toEqual([0, 1, 2, 3])
  expect(payments.map(payment => payment.amount)).toEqual([0, 0, 0, 0])
})
