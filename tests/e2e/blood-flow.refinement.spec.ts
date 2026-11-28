import { expect, test } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { scorePatterns } from '../../src/game/variants/lotus/patterns/score'

const dir = 'work/blood-flow-refinement'
const motion = process.env.CI ? '&motionScale=3' : ''
test.setTimeout(60_000)
test.use({ video: {mode:'on',size:{width:1280,height:720}} })
test('records the four default information states for visual review', async ({ page }) => {
  await mkdir(dir, { recursive: true })
  await page.goto(`/tests/e2e/fixtures/blood-flow.html?count=0&theme=llmAnime&controls=1&hudStates=1${motion}`)
  await expect(page.locator('.table-loading')).toHaveCount(0, { timeout: 30_000 })
  for (const [label, state] of [['等待画面','waiting'],['选牌画面','selection'],['可胡画面','preview']]) {
    await page.getByRole('button', {name:label,exact:true}).click()
    await page.screenshot({path:`${dir}/info-${state}.png`})
  }
  for (const label of ['胡','碰','杠','吃','过']) await expect(page.locator('.action-bar').getByRole('button',{name:label,exact:true})).toBeVisible()
  await expect(page.locator('.flip-indicator-body')).toBeHidden()
  await page.getByRole('button',{name:'翻精指示牌',exact:true}).click()
  await expect(page.locator('.flip-indicator-body')).toContainText('二骰 2 + 4')
  await page.getByRole('button',{name:'翻精指示牌',exact:true}).click()
  await page.getByRole('button',{name:'高番自摸',exact:true}).click()
  await expect(page.locator('[data-payment-seat="0"]:visible')).toHaveCount(1, { timeout: 15_000 })
  await page.screenshot({path:`${dir}/info-payment.png`})
})

test('records representative high win at normal speed', async ({ page }) => {
  await mkdir(dir, { recursive: true })
  await page.goto('/tests/e2e/fixtures/blood-flow.html?count=3&theme=llmAnime&controls=1')
  await expect(page.locator('.table-loading')).toHaveCount(0, { timeout: 30_000 })
  await page.getByRole('button',{name:'高番自摸',exact:true}).click()
  const start = Date.now(), times:number[] = []
  for (let frame=0;frame<18;frame++) {
    times.push(Date.now()-start)
    await page.screenshot({path:`${dir}/single-high-${String(frame).padStart(3,'0')}.png`})
    await page.waitForTimeout(100)
  }
  await writeFile(`${dir}/single-high-times.json`,JSON.stringify(times))
  await expect(page.locator('.blood-flow-cue')).toHaveCount(0)
  await page.getByRole('button',{name:'普通点炮',exact:true}).click()
  await page.waitForTimeout(950)
  await page.screenshot({path:`${dir}/ordinary-baseline.png`})
  await expect(page.locator('.blood-flow-cue')).toHaveCount(0, {timeout:5000})
  await page.close()
  await page.video()!.saveAs(`${dir}/single-high-normal.webm`)
})

test('records source, winners and payments without mixing their seats', async ({page}) => {
  test.setTimeout(180_000)
  await mkdir(dir,{recursive:true})
  await page.goto(`/tests/e2e/fixtures/blood-flow.html?count=3&theme=llmAnime&controls=1${motion}`)
  await expect(page.locator('.table-loading')).toHaveCount(0, { timeout: 30_000 })
  const scenarios = [
    {name:'own-discard-win',kind:'discard',source:1,winners:[0],pattern:'pure-suit'},
    {name:'own-discard-loss',kind:'discard',source:0,winners:[3],pattern:'big-three-dragons'},
    {name:'other-draw',kind:'draw',source:2,winners:[2],pattern:'all-green'},
    {name:'two-winners',kind:'multi',source:1,winners:[0,2],pattern:''},
    {name:'three-winners',kind:'multi',source:0,winners:[1,2,3],pattern:''},
  ]
  for (const scene of scenarios) {
    await page.evaluate(async s=>{
      // Sample inside the browser: taking a readable-frame screenshot can
      // outlast the short payment phase, particularly while recording video.
      ;(window as any).__scenePayments = null
      const samplePayments=()=>{
        const nodes=[...document.querySelectorAll('[data-payment-seat]')]
        if(nodes.length) (window as any).__scenePayments=nodes.map(e=>({seat:Number(e.getAttribute('data-payment-seat')),amount:Number(e.getAttribute('data-payment-amount'))}))
        else requestAnimationFrame(samplePayments)
      }
      requestAnimationFrame(samplePayments)
      if(s.kind==='multi') (window as any).__appendBloodFlowMultiWin(s.winners,s.source)
      else await (window as any).__playBloodFlowScenario(s.kind,s.source,s.winners,[s.pattern],true)
    },scene)
    if(scene.kind==='multi'){
      await expect(page.locator('.blood-flow-multi-intro')).toContainText('一炮多响')
    }
    if (!process.env.CI) await page.screenshot({path:`${dir}/${scene.name}-source.png`})
    const actors = await page.waitForFunction(count => {
      const seats = Array.from(document.querySelectorAll('[data-actor-seat]'), el => Number(el.getAttribute('data-actor-seat')))
      return seats.length === count ? seats.sort() : null
    }, scene.winners.length, { timeout: 20_000 })
    expect(await actors.jsonValue()).toEqual([...scene.winners].sort())
    if (!process.env.CI) await page.screenshot({path:`${dir}/${scene.name}-actors.png`})
    const titleFrame = await page.waitForFunction(count => {
      if (document.querySelector('.blood-flow-cue')?.getAttribute('data-phase') !== 'readable') return null
      const titles = Array.from(document.querySelectorAll('[data-title-seat]'), element => {
        const { y, height } = element.getBoundingClientRect()
        return { seat: Number(element.getAttribute('data-title-seat')), ratio: (y + height / 2) / innerHeight }
      })
      return titles.length === count && !document.querySelector('[data-actor-seat]') ? titles : null
    }, scene.winners.length, { timeout: 20_000 })
    const titles = await titleFrame.jsonValue()
    if (scene.winners.includes(0)) expect(titles.find(title => title.seat === 0)?.ratio).toBeGreaterThan(.66)
    if (!process.env.CI) await page.screenshot({path:`${dir}/${scene.name}-titles.png`})
    await page.waitForFunction(()=>(window as any).__scenePayments !== null)
    const payments=await page.evaluate(()=>(window as any).__scenePayments as {seat:number;amount:number}[])
    for(const winner of scene.winners) expect(payments.find(p=>p.seat===winner)?.amount).toBeGreaterThan(0)
    expect(new Set(payments.map(p=>p.seat)).size).toBe(payments.length)
    expect(payments.reduce((n,p)=>n+p.amount,0)).toBe(0)
    await writeFile(`${dir}/${scene.name}-payments.json`,JSON.stringify(payments))
    if(await page.locator('[data-payment-seat]').count()) await page.screenshot({path:`${dir}/${scene.name}-payment.png`})
    await expect(page.locator('.blood-flow-cue')).toHaveCount(0, { timeout: 20_000 })
  }
  await page.close()
  await page.video()!.saveAs(`${dir}/source-winners-normal.webm`)
})

test('coalesces ten repeated wins and ignores repeated display snapshots', async ({page})=>{
  const extraWins = 9
  const expectedPayment = 3 * extraWins * scorePatterns(['all-green'], true, 'self-draw').paymentPerPayer
  await page.goto(`/tests/e2e/fixtures/blood-flow.html?count=3&theme=llmAnime&controls=1${motion}`)
  await expect(page.locator('.table-loading')).toHaveCount(0, { timeout: 30_000 })
  await page.getByRole('button',{name:'高番自摸',exact:true}).click()
  await page.evaluate(count=>{for(let i=0;i<count;i++) (window as any).__appendBloodFlowWin(); for(let i=0;i<3;i++) (window as any).__refreshBloodFlowResult()}, extraWins)
  await expect(page.locator('[data-pile-seat="0"]')).toContainText(/胡\s*13次/)
  await page.waitForFunction(()=>document.querySelector('.blood-flow-cue')?.getAttribute('data-cue-id')?.includes('|'))
  await page.waitForFunction(()=>document.querySelector('.blood-flow-cue')?.getAttribute('data-phase')==='score')
  await expect(page.locator('[data-payment-seat="0"]')).toContainText(new RegExp(`合计\\s*\\+${expectedPayment}(?!\\d)`))
  await page.screenshot({path:`${dir}/ten-wins-merged.png`})
  await expect(page.locator('.blood-flow-cue')).toHaveCount(0, { timeout: 15_000 })
  await page.evaluate(()=>(window as any).__refreshBloodFlowResult())
  await page.waitForTimeout(150)
  await expect(page.locator('.blood-flow-cue')).toHaveCount(0)
  await expect(page.locator('[data-pile-seat="0"]')).toContainText(/胡\s*13次/)
})
