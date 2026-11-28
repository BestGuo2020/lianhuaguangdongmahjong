import { expect, test } from '@playwright/test'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// 对局回放端到端（三个玩法）：
// fixture 用真实引擎各打完整场东风场并落库到 IndexedDB → 真实 App 在大厅列出 → 打开 3D 回放视图。
test.describe.configure({ mode: 'serial' })
test.setTimeout(720_000)

const OUT = 'work/replay-e2e'

interface FixtureMatch {
  rulesetId: string
  rulesetName: string
  themeName: string
  rounds: number
  status: string
  rank: number | null
  flipTile: string | null
  jokers: number
  steps: number
  wins: number
  labels: string[]
  roundNumbers: number[]
  hooksLog: string[]
}

test('整场录制可在真实 App 里回放（三种玩法 / 列表 / 3D 牌桌 / 单步 / 切局 / 视角 / 主题）', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => {
    // 诊断用：把栈打出来（three.js 的 program.isReady 这类 teardown 竞态只有栈能定位）
    console.log(`[pageerror] ${error.message}\n${error.stack ?? ''}`)
    errors.push(error.message)
  })
  await mkdir(OUT, { recursive: true })

  // ── 1. 真实引擎跑完三种玩法并入本地库 ──
  await page.goto('/tests/e2e/fixtures/replay.html')
  await expect(page.locator('body')).toHaveAttribute('data-replay-fixture', 'ready', { timeout: 360_000 })
  const fixture = await page.evaluate(() => (
    window as unknown as { __replayFixture: { matches: FixtureMatch[]; errors: string[] } }
  ).__replayFixture)
  expect(fixture.errors).toEqual([])
  expect(fixture.matches).toHaveLength(3)

  // ── 0b. AI 分析记录（§10.4/§10.6）：真实浏览器跑完血流后，从**独立分析库**读回并解码校验 ──
  // 断言"能归因的最小闭环"确实落了盘：场次配置（含指纹）、决策前态（含合法动作）、
  // 决策（窗口/座位/来源/执行状态/耗时），并确认落库是**压缩后的二进制块**（§9.3）。
  const analysisProbe = await page.evaluate(async () => {
    const dbs = await indexedDB.databases?.().catch(() => [])
    if (!(dbs ?? []).some(entry => entry.name === 'lianhua-guangma-analysis')) return { present: false }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lianhua-guangma-analysis')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const readAll = <T,>(store: string) => new Promise<T[]>((resolve, reject) => {
      const tx = db.transaction(store, 'readonly')
      const request = tx.objectStore(store).getAll()
      request.onsuccess = () => resolve(request.result as T[])
      request.onerror = () => reject(request.error)
    })
    const matches = await readAll<{ matchId: string; status: string; parts: number; storedBytes: number; blockCount: number; configIds: string[] }>('matches')
    const blocks = await readAll<{ matchId: string; sequence: number; codec: string; rawBytes: number; storedBytes: number; parts: number; checksum: string; payload: Uint8Array }>('blocks')
    db.close()
    const { decodeAnalysisBlock } = await import('/src/game/replay/analysis/codec.ts')
    const gathered: Array<{ tag: string; value: Record<string, unknown> }> = []
    for (const block of blocks.sort((a, b) => a.sequence - b.sequence)) {
      // 校验值由存储侧保管（已在存储单测覆盖）；这里以解码成功为准。
      const decoded = await decodeAnalysisBlock({
        sequence: block.sequence, codec: block.codec as 'gzip' | 'raw', rawBytes: block.rawBytes,
        storedBytes: block.storedBytes, checksum: block.checksum, parts: block.parts, payload: new Uint8Array(block.payload),
      })
      if (!decoded.parts) return { present: true, error: `解码失败 seq=${block.sequence} ${String(decoded.error)}` }
      gathered.push(...(decoded.parts as Array<{ tag: string; value: Record<string, unknown> }>))
    }
    return {
      present: true,
      matches,
      codecs: [...new Set(blocks.map(block => block.codec))],
      compressed: blocks.some(block => block.storedBytes < block.rawBytes),
      parts: gathered,
    }
  })
  expect(analysisProbe.present, '血流跑完后应存在独立分析库').toBe(true)
  // 探针不得静默失败：解码出错必须直接失败。此前 checksum 传空串导致解码全失败、
  // 条件为假、整段分析断言被静默跳过（第 8 轮至第 35 轮），所以这里必须兜住。
  expect(
    'error' in analysisProbe ? (analysisProbe as { error?: string }).error : null,
    '分析探针解码失败：断言块会被整段跳过，必须先修探针',
  ).toBeNull()
  if (analysisProbe.present && !('error' in analysisProbe)) {
    const probe = analysisProbe as unknown as {
      matches: Array<{ status: string; parts: number; storedBytes: number; blockCount: number; configIds: string[] }>
      codecs: string[]; compressed: boolean
      parts: Array<{ tag: string; value: Record<string, unknown> }>
    }
    const analysisMatch = probe.matches[0]
    expect(analysisMatch, '分析区应有本场记录').toBeTruthy()
    expect(analysisMatch.status).toBe('complete')
    expect(analysisMatch.parts).toBeGreaterThan(0)
    expect(analysisMatch.blockCount).toBeGreaterThan(0)
    expect(analysisMatch.storedBytes).toBeGreaterThan(0)
    // §9.4：引用登记的权威来源是 owners 表（元数据里的 configIds 只是顺带记录，
    // 且引用登记发生在元数据创建之前，拿它当依据会误判成"没登记"）。
    const configRecords = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('lianhua-guangma-analysis')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const records = await new Promise<Array<{ id: string; owners: string[] }>>((resolve, reject) => {
        const tx = db.transaction('configs', 'readonly')
        const request = tx.objectStore('configs').getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      return records
    })
    expect(configRecords.length, '真实运行应登记配置引用（owners 表）').toBeGreaterThan(0)
    expect(configRecords[0].owners.length, '引用应指向本场').toBeGreaterThan(0)
    expect(probe.codecs).toContain('gzip')
    expect(probe.compressed, '落库应为压缩后的二进制块').toBe(true)

    const config = probe.parts.find(part => part.tag === 'config')!.value
    expect(config.rulesVersion).toBeTruthy()
    expect(String(config.rulesFingerprint)).toMatch(/^fnv1a-/)
    expect(String(config.aiFingerprint)).toMatch(/^fnv1a-/)
    expect((config.seatControl as string[])[0]).toBe('human')

    const states = probe.parts.filter(part => part.tag === 'decisionState').map(part => part.value)
    expect(states.length).toBeGreaterThan(0)
    expect((states[0].legalActions as unknown[]).length).toBeGreaterThan(0)

    const decisions = probe.parts.filter(part => part.tag === 'decision').map(part => part.value)
    expect(decisions.length).toBeGreaterThan(0)
    const last = decisions.at(-1)!
    expect(last.windowId).toBeTruthy()
    expect(typeof last.seat).toBe('number')
    expect(['human', 'local-strategy', 'model', 'model-fallback', 'rule-auto', 'countdown-fallback', 'unknown'])
      .toContain(last.source)
    expect(['pending', 'executed', 'overridden', 'window-expired', 'state-changed', 'rejected-illegal', 'cancelled'])
      .toContain((last.execution as { status: string }).status)
    expect(last.timing).toBeTruthy()

    // 计分流水（§5）：引用权威账本，每次胡牌批次/杠一条；赢家与付款座位可从 deltas 推出，分数守恒
    const settlements = probe.parts.filter(part => part.tag === 'settlement').map(part => part.value)
    expect(settlements.length, '血流一场必然有结算').toBeGreaterThan(0)
    const firstSettlement = settlements[0]
    expect(firstSettlement.batchId).toBeTruthy()
    expect(firstSettlement.kind).toBeTruthy()
    expect((firstSettlement.deltas as number[]).length).toBe(4)
    expect((firstSettlement.scoresAfter as number[]).length).toBe(4)
    expect((firstSettlement.deltas as number[]).reduce((sum, delta) => sum + delta, 0)).toBe(0)

    // 赛后复现数据（§6）：每局一条，含完整初始牌墙与权威命令序列（含过牌）
    const reproductions = probe.parts.filter(part => part.tag === 'reproduction').map(part => part.value)
    expect(reproductions.length, '每局应有一条复现数据').toBeGreaterThan(0)
    const reproduction = reproductions[0]
    expect(reproduction.available).toBe(true)
    const wall = reproduction.initialWall as string[]
    // 记的是**发牌后剩余牌墙**（136 − 翻精墩 2 − 发牌 53 = 81），不是整副牌。
    // 复现所需是"剩余牌墙 + 四家初始手牌"（引擎按 opening.players[].hand 建手牌），两者齐备即可重跑。
    expect(wall.length).toBeGreaterThan(0)
    expect(wall.length).toBeLessThanOrEqual(136)
    expect((reproduction.initialHands as string[][]).length).toBe(4)
    expect(typeof reproduction.dealerDrawnIndex).toBe('number')
    expect(typeof reproduction.dealer).toBe('number')
    // §6：当局开局分数必须落库（缺了它重跑只能从初始分起步，第 2 局以后的结束分数不可比对）
    expect((reproduction.openingScores as number[] | undefined)?.length, '每局都应记录开局分数').toBe(4)
    const commands = reproduction.commands as Array<{ seat: number; kind: string; resolution?: string; windowId?: string; windowKind?: string }>
    expect(commands.length, '应有权威命令序列').toBeGreaterThan(0)
    expect(commands.every(entry => typeof entry.seat === 'number' && typeof entry.kind === 'string')).toBe(true)
    // 记录格式自洽（回归护栏）：真实命令必须带窗口归属与窗口类型 ——
    // 缺 windowId 会被校验器排到序列末尾（重放错开一个窗口），缺 windowKind 则无法做 §11 的两侧对照。
    const realCommands = commands.filter(entry => (entry.resolution ?? 'command') === 'command')
    expect(realCommands.length, '应有真实命令条目').toBeGreaterThan(0)
    expect(realCommands.filter(entry => !entry.windowId), '真实命令必须带 windowId').toEqual([])
    expect(realCommands.filter(entry => !entry.windowKind), '真实命令必须带 windowKind（记录的窗口类型）').toEqual([])

    // 诊断**先落盘**（放在任何可能失败的断言之前）：每局开局的原始数字 + 命令来源计数。
    // 之前的顺序错了——写盘在 §10.6 断言之后，断言一失败就什么都拿不到。
    const diagRoot = fileURLToPath(new URL('../..', import.meta.url))
    const diagFile = `${diagRoot}/tmp/analysis-diagnostics.json`
    await mkdir(`${diagRoot}/tmp`, { recursive: true })
    await writeFile(diagFile, JSON.stringify({
      reproductions: probe.parts.filter(part => part.tag === 'reproduction').map(part => {
        const value = part.value as {
          roundIndex?: number; initialHands?: string[][]; dealerDrawnIndex?: number
          initialWall?: string[]; commands?: Array<{ resolution?: string }>
        }
        const resolutions: Record<string, number> = {}
        for (const entry of value.commands ?? []) {
          const key = entry.resolution ?? 'command'
          resolutions[key] = (resolutions[key] ?? 0) + 1
        }
        return {
          roundIndex: value.roundIndex,
          handSizes: (value.initialHands ?? []).map(hand => hand.length),
          dealerDrawnIndex: value.dealerDrawnIndex,
          wallSize: (value.initialWall ?? []).length,
          commands: (value.commands ?? []).length,
          resolutions,
        }
      }),
      analysisStatus: analysisMatch.status,
      storedBytes: analysisMatch.storedBytes,
    }, null, 2))
    expect((await readFile(diagFile, 'utf8')).length, '诊断应落盘').toBeGreaterThan(0)

    // §10.6：把**真实录制**的复现数据喂回引擎重跑，必须能到达该局结束（记录足够复现）
    const replayProbe = await page.evaluate(async () => {
      const { decodeAnalysisBlock } = await import('/src/game/replay/analysis/codec.ts')
      const { replayReproduction } = await import('/src/game/replay/analysis/replayReproduction.ts')
      void decodeAnalysisBlock
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('lianhua-guangma-analysis')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      const blocks = await new Promise<Array<{ sequence: number; codec: string; rawBytes: number; storedBytes: number; parts: number; checksum: string; payload: Uint8Array }>>((resolve, reject) => {
        const tx = db.transaction('blocks', 'readonly')
        const request = tx.objectStore('blocks').getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      db.close()
      const { decodeAnalysisBlock: decode } = await import('/src/game/replay/analysis/codec.ts')
      const gathered: Array<{ tag: string; value: Record<string, unknown> }> = []
      for (const block of blocks.sort((a, b) => a.sequence - b.sequence)) {
        const decoded = await decode({
          sequence: block.sequence, codec: block.codec as 'gzip' | 'raw', rawBytes: block.rawBytes,
          storedBytes: block.storedBytes, checksum: block.checksum, parts: block.parts, payload: new Uint8Array(block.payload),
        })
        if (decoded.parts) gathered.push(...(decoded.parts as Array<{ tag: string; value: Record<string, unknown> }>))
      }
      const reproduction = gathered.filter(part => part.tag === 'reproduction').map(part => part.value)[0] as never
      if (!reproduction) return { ran: false, results: [], displayEndScores: null }
      const record = reproduction as unknown as { commands?: unknown[] }
      void record

      // 展示回放的该局结束快照（另一个库）：既是 §10.6 的期望分数，也用于与重跑结果比对。
      // **必须先读**：把期望分数喂给校验器，`scoresMatch` 才有意义（否则 ok 只证明"能跑完"）。
      const replayDb = await new Promise<IDBDatabase | null>((resolve) => {
        const request = indexedDB.open('lianhua-guangma-replay')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => resolve(null)
      })
      let displayRoundScores: Array<number[] | null> = []
      if (replayDb) {
        const readAll = <T,>(store: string) => new Promise<T[]>((resolve) => {
          const tx = replayDb.transaction(store, 'readonly')
          const request = tx.objectStore(store).getAll()
          request.onsuccess = () => resolve(request.result as T[])
          request.onerror = () => resolve([])
        })
        const matches = await readAll<{ id: string; rulesetId: string }>('matches')
        const bloodFlow = matches.find(match => match.rulesetId === 'lotus-blood-flow')
        const rounds = await readAll<{ matchId: string; index: number; final?: { scores?: number[] } | null }>('rounds')
        displayRoundScores = rounds
          .filter(round => round.matchId === bloodFlow?.id)
          .sort((a, b) => a.index - b.index)
          .map(round => (round.final?.scores ? [...round.final.scores] : null))
        replayDb.close()
      }

      const reproductions = gathered.filter(part => part.tag === 'reproduction').map(part => part.value)
      const results = reproductions.map((candidate, index) => {
        const value = candidate as unknown as { commands?: Array<{ seat: number; kind: string }> }
        return replayReproduction({
          reproduction: candidate as never,
          commands: (value.commands ?? []) as never,
          // 逐局喂期望分数：§10.6 的"同一结束状态"包含分数，没有期望分数的 ok 只等于"能跑完"。
          ...(displayRoundScores[index] ? { expectedScores: displayRoundScores[index]! } : {}),
        })
      })
      return { ran: true, results, displayRoundScores }
    })
    expect(replayProbe.ran, '应能取到复现数据').toBe(true)
    // 计数日志放在断言之前：失败时也能看到数字
    console.log(`[analysis] 复现记录 ${replayProbe.results.length} 局 / 展示回放 ${replayProbe.displayRoundScores.length} 局`)
    // §10.6 断言已**收紧**（2026-09-21）：真实录像必须逐局复现成功，不再允许"失败但原因确切" ——
    // 那种写法会掩盖真实缺陷（此前四局都停在命令不匹配处，却一直"通过"）。
    // 唯一设计上不可复现的情形是记录里的 `auto` 标记（权威机器人代决且未回传选择），
    // 本 path（autoplay 本地对局 + worker 回传 botAction）不会产生 auto，因此这里要求全部成功。
    for (const result of replayProbe.results) {
      expect(result.reason, '真实录像的每一局都应复现成功').toBeNull()
      expect(result.submitted, '记录条目必须被逐条消费完').toBe(result.recorded)
      expect(result.finalScores).toHaveLength(4)
      expect(result.scoresMatch, '喂了期望分数时，结束分数必须逐家一致').toBe(true)
      expect(result.kindMismatches, '两侧同编号窗口的类型应逐点对应（§11）').toBe(0)
    }
    // 充分条件：按**局序**逐局比对（两边的局号口径未必一致，但时间顺序一致；
    // 之前"两边各取最后一个"的写法会因编号错位偶发失败——随机牌局下时红时绿）。
    expect(replayProbe.results.length, '两边的局数应一致').toBe(replayProbe.displayRoundScores.length)
    expect(replayProbe.displayRoundScores.filter(scores => scores).length, '每局都应有结束快照').toBe(replayProbe.results.length)
    replayProbe.results.forEach((result, index) => {
      // 逐局都要比对（上面已要求全部 ok）；展示回放快照是 §9.3 的公开字段唯一来源，两边必须一致。
      expect(result.finalScores, `第 ${index + 1} 局结束分数应与展示回放一致`).toEqual(replayProbe.displayRoundScores[index])
    })

    // 响应窗口检查点（§9.3）：有响应窗口就该有检查点；看不到手牌时必须如实降级为 partial
    const checkpoints = probe.parts.filter(part => part.tag === 'responderCheckpoint').map(part => part.value)
    const claimDecisions = decisions.filter(decision => decision.windowKind === 'claim')
    if (claimDecisions.length > 0) {
      if (checkpoints.length > 0) {
        const checkpoint = checkpoints[0]
        expect(typeof checkpoint.seat).toBe('number')
        expect(Array.isArray(checkpoint.hand)).toBe(true)
        expect((checkpoint.hand as string[]).length).toBeGreaterThan(0)
        expect(typeof checkpoint.drawnTileIndex).toBe('number')
        // 检查点必须能关联回某个决策
        expect(decisions.some(decision => decision.id === checkpoint.decisionId)).toBe(true)
      } else {
        // 一个检查点都没有 ⇒ 该场的响应窗口手牌确实看不到，必须如实标为 partial
        expect(analysisMatch.status, '没有检查点就必须如实标为不完整').toBe('partial')
      }
    }
    // 把计数打出来：pass 时也能确认"数据到底有没有真的落库"，而不是只看断言通过
    console.log(`[analysis] 记录 ${analysisMatch.parts} 条 / ${analysisMatch.blockCount} 块 / ${analysisMatch.storedBytes} 字节；`
      + ` 决策 ${decisions.length}（其中响应窗口 ${claimDecisions.length}）、检查点 ${checkpoints.length}、`
      + ` 被收窄动作 ${probe.parts.filter(part => JSON.stringify(part.value).includes('big-hand-route')).length} 处、`
      + ` 完整性 ${analysisMatch.status}`)
    // 容量基线（§9.1）：真实一场流血的规模 → 离线换算"50 场占多少"。
    // 用绝对路径（测试进程的 cwd 未必是仓库根，上一轮相对路径曾静默落空），并断言文件确实能读回。
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
    const sizeFile = `${repoRoot}/tmp/analysis-size.json`
    const tagCounts: Record<string, number> = {}
    for (const part of probe.parts) tagCounts[part.tag] = (tagCounts[part.tag] ?? 0) + 1
    await mkdir(`${repoRoot}/tmp`, { recursive: true })
    // 命令来源计数：command=可复现（本端决策或权威机器人回传）、auto=不可复现（选择不在记录里）、expire=超时推进
    const commandResolutions: Record<string, number> = {}
    for (const part of probe.parts) {
      if (part.tag !== 'reproduction') continue
      for (const command of ((part.value as { commands?: Array<{ resolution?: string }> }).commands ?? [])) {
        const key = command.resolution ?? 'command'
        commandResolutions[key] = (commandResolutions[key] ?? 0) + 1
      }
    }
    await writeFile(sizeFile, JSON.stringify({
      capturedAt: new Date().toISOString(),
      rounds: replayProbe.results.length,
      match: analysisMatch,
      codecs: probe.codecs,
      tags: tagCounts,
      commandResolutions,
      replayOk: replayProbe.results.map(result => result.ok),
      // 每局的复现进度：submitted/recorded —— 量化"离跑完全部记录还差多少"，
      // 也让"跑到终局但未消费完（提前结束）"与"中途卡住"两类失败可区分。
      replayProgress: replayProbe.results.map(result => `${result.submitted}/${result.recorded}`),
      // §11：两侧同编号窗口类型不一致的次数（0 = 窗口序列逐点对应）
      kindMismatches: replayProbe.results.map(result => result.kindMismatches),
      // §11：推进来源（expire 应用/丢弃、无窗口归属条目）—— 成功时也要能看出"靠命令还是靠超时跑完"
      expireMetrics: replayProbe.results.map(result => result.metrics),
      scoresMatch: replayProbe.results.map(result => result.scoresMatch),
      // 每局开局的原始数字：用来核对"庄家第 14 张"这件事（引擎会先按该下标删一张再校验）
      reproductions: probe.parts.filter(part => part.tag === 'reproduction').map(part => {
        const value = part.value as { roundIndex?: number; initialHands?: string[][]; dealerDrawnIndex?: number; initialWall?: string[]; commands?: unknown[]; openingScores?: number[] }
        const commands = (value.commands ?? []) as Array<{ resolution?: string; windowId?: string; windowKind?: string }>
        return {
          roundIndex: value.roundIndex,
          handSizes: (value.initialHands ?? []).map(hand => hand.length),
          dealerDrawnIndex: value.dealerDrawnIndex,
          wallSize: (value.initialWall ?? []).length,
          // §6：当局开局分数必须落库，否则第 2 局以后的结束分数不可比对
          openingScores: value.openingScores ?? null,
          commands: commands.length,
          // 记录格式自洽性：命令条目必须带窗口归属与窗口类型（缺 windowId 会被排到序列末尾）
          commandsWithoutWindowId: commands.filter(entry => (entry.resolution ?? 'command') === 'command' && !entry.windowId).length,
          commandsWithoutWindowKind: commands.filter(entry => (entry.resolution ?? 'command') === 'command' && !entry.windowKind).length,
        }
      }),
      replayReasons: replayProbe.results.map(result => result.reason),
      allMatches: probe.matches,
    }, null, 2))
    expect((await readFile(sizeFile, 'utf8')).length, `容量基线应落盘：${sizeFile}`).toBeGreaterThan(0)
  }

  const byRuleset = (id: string) => fixture.matches.find((match) => match.rulesetId === id)!
  for (const id of ['lotus-classic', 'lotus-legacy', 'lotus-blood-flow']) {
    const recorded = byRuleset(id)
    const detail = `${id} 诊断：labels=[${recorded.labels.join('|')}] roundNumbers=[${recorded.roundNumbers.join(',')}] hooks=[${recorded.hooksLog.join(' ; ')}]`
    expect(recorded.rounds, `${id} 局数 ${detail}`).toBeGreaterThanOrEqual(4)
    expect(recorded.steps, `${id} 事件数 ${detail}`).toBeGreaterThan(20)
    expect(recorded.status, `${id} 场次状态 ${detail}`).toBe('finished')
    expect(recorded.rank, `${id} 位次`).toBeGreaterThanOrEqual(1)
    expect(recorded.rank, `${id} 位次`).toBeLessThanOrEqual(4)
  }
  // 广麻以白板为癞子，无翻精指示牌；两种莲花玩法都有翻精
  expect(byRuleset('lotus-classic').flipTile).toBeNull()
  expect(byRuleset('lotus-classic').jokers).toBe(1)
  expect(byRuleset('lotus-legacy').flipTile).not.toBeNull()
  expect(byRuleset('lotus-blood-flow').flipTile).not.toBeNull()
  // 血流一局可多次胡牌：和牌事件数应明显多于局数
  expect(byRuleset('lotus-blood-flow').wins).toBeGreaterThanOrEqual(4)

  // ── 2. 大厅列表：三种玩法各一行，玩法 / 场次 / 日期 / 位次 / 主题齐全 ──
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '莲花广麻' })).toBeVisible()
  await page.getByTestId('open-replay').click()
  await expect(page.getByTestId('replay-list')).toBeVisible()
  const rows = page.locator('.replay-row')
  await expect(rows).toHaveCount(3)
  // 用户可见文案不暴露底层实现（只讲"仅保存在浏览器，不上传服务器"）
  await expect(page.locator('.replay-list-note')).toHaveText('仅保存在浏览器，不上传服务器。')
  await expect(page.locator('.replay-list-card')).not.toContainText('IndexedDB')
  const rowOf = (label: string) => page.locator('.replay-row').filter({ hasText: label })
  await expect(rowOf('莲花麻将·血流')).toContainText('东风场')
  await expect(rowOf('莲花麻将·血流')).toContainText('主题 大模型专属')
  await expect(rowOf('莲花麻将 · 东风场')).toContainText('主题 红木金丝')
  await expect(rowOf('莲花广麻')).toContainText('主题 默认墨玉')
  for (const label of ['莲花麻将·血流', '莲花麻将 · 东风场', '莲花广麻']) {
    await expect(rowOf(label)).toContainText(/\d+局 · [1-4]位/)
    await expect(rowOf(label)).toContainText(/\d{2}:\d{2}/)
  }
  // 等入场动画结束再截图与校验底色（否则截到半透明中间态）
  await page.waitForTimeout(600)
  const cardBackground = await page.locator('.replay-list-card').evaluate((el) => getComputedStyle(el).backgroundImage)
  expect(cardBackground).not.toBe('none')
  await page.screenshot({ path: `${OUT}/01-list.png` })

  // ── 2b. 导出 JSON 牌谱（真下载，校验文件名与内容）──
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    rowOf('莲花广麻').getByTestId('replay-export').click(),
  ])
  expect(download.suggestedFilename()).toMatch(/^replay-lotus-classic-\d{8}-\d{4}-[0-9a-z]{0,8}\.json$/)
  const downloadPath = await download.path()
  expect(downloadPath).toBeTruthy()
  const exported = JSON.parse(await readFile(downloadPath!, 'utf8')) as {
    kind: string
    match: { rulesetName: string; roundCount: number }
    rounds: Array<{ roundLabel: string; steps: unknown[] }>
  }
  expect(exported.kind).toBe('lianhua-replay')
  expect(exported.match.rulesetName).toBe('莲花广麻')
  expect(exported.rounds).toHaveLength(exported.match.roundCount)
  expect(exported.rounds.every((round) => Array.isArray(round.steps))).toBe(true)
  await expect(page.getByTestId('replay-hint')).toContainText('已导出')

  // ── 2c. 保留策略（本机偏好）──
  const keepSelect = page.getByTestId('replay-keep-count')
  await expect(keepSelect).toHaveValue('50')
  await keepSelect.selectOption('10')
  await expect(page.getByTestId('replay-hint')).toContainText('保留最近 10 场')
  await expect(keepSelect).toHaveValue('10')
  await expect(page.locator('.replay-list-count')).toContainText('已存 3 场')
  // 回到默认上限，避免影响后续断言
  await keepSelect.selectOption('50')
  await expect(keepSelect).toHaveValue('50')

  // ── 2c-2. AI 分析记录开关（§9.2）：界面上真的有入口，且落盘 + 只改录制、不改对局 ──
  const analysisSwitch = page.getByTestId('replay-analysis-enabled')
  await expect(analysisSwitch, '分析开关应在列表控制条里可见').toBeVisible()
  await expect(analysisSwitch, 'dev 默认开启').toBeChecked()
  await analysisSwitch.uncheck()
  await expect(page.getByTestId('replay-hint')).toContainText('已关闭 AI 分析记录')
  expect(await page.evaluate(() => localStorage.getItem('lgm_analysis_enabled')), '关掉要落盘').toBe('0')
  await analysisSwitch.check()
  await expect(page.getByTestId('replay-hint')).toContainText('已开启 AI 分析记录')
  expect(await page.evaluate(() => localStorage.getItem('lgm_analysis_enabled')), '打开要落盘').toBe('1')
  await expect(analysisSwitch).toBeChecked()

  // ── 2d. 独立分析区（§9.2、§10.7）：行内状态 / 自包含分析包 / 只删分析保留牌谱 ──
  const bloodRow = rowOf('莲花麻将·血流')
  await expect(bloodRow.getByTestId('replay-analysis-status')).toHaveText('分析：完整')
  // 另外两场录制时分析没开：必须显示「未开启」，与「缺少决策分析记录」（旧录像）区分开（§10.7）
  await expect(rowOf('莲花广麻').getByTestId('replay-analysis-status')).toHaveText('分析：未开启')
  await expect(rowOf('莲花麻将 · 东风场').getByTestId('replay-analysis-status')).toHaveText('分析：未开启')

  // 导出分析包：必须**自包含**（记录 + 被引用的配置 + 展示回放），并如实标注能否精确复现
  const [analysisDownload] = await Promise.all([
    page.waitForEvent('download'),
    bloodRow.getByTestId('replay-analysis-export').click(),
  ])
  expect(analysisDownload.suggestedFilename()).toMatch(/^analysis-lotus-blood-flow-\d{8}-\d{4}-[0-9a-z]{0,8}\.json$/)
  const analysisPath = await analysisDownload.path()
  expect(analysisPath).toBeTruthy()
  const pack = JSON.parse(await readFile(analysisPath!, 'utf8')) as {
    kind: string
    schemaVersion: number
    reproductionCapable: boolean
    manifest: { recordsTotal: number; configurations: number; includesReplay: boolean; configReferencesClosed: boolean; missing: string[] }
    configurations: unknown[]
    records: Array<{ tag: string }>
    replay: { rounds: Array<{ steps: unknown[] }> }
  }
  expect(pack.kind).toBe('lianhua-analysis')
  expect(pack.schemaVersion).toBeGreaterThan(0)
  expect(pack.records.length, '分析包应带上全部分析记录').toBeGreaterThan(100)
  expect(pack.configurations.length, '被引用的配置必须随包带走').toBeGreaterThan(0)
  expect(pack.manifest.configReferencesClosed, '引用要闭合：不能只有 id 没有正文').toBe(true)
  expect(pack.manifest.includesReplay, '公开字段的唯一来源是展示回放，必须随包带走').toBe(true)
  expect(pack.replay.rounds).toHaveLength(4)
  expect(pack.replay.rounds.every(round => round.steps.length > 0)).toBe(true)
  expect(pack.reproductionCapable, '完整录像的分析包应可用于精确复现（§10.6）').toBe(true)
  expect(pack.manifest.missing).toEqual([])
  await expect(page.getByTestId('replay-hint')).toContainText('已导出分析包')

  // 只删分析、保留可观看回放（§9.2）：状态变「已删除」，牌谱不受影响（下面第 3 节会真的打开它看）
  page.once('dialog', (dialog) => void dialog.accept())
  await bloodRow.getByTestId('replay-analysis-remove').click()
  await expect(bloodRow.getByTestId('replay-analysis-status')).toHaveText('分析：已删除')
  await expect(page.getByTestId('replay-hint')).toContainText('牌谱仍可观看')
  // 删除后不能再导出分析（否则会产出空壳包还说是完整的）
  await expect(bloodRow.getByTestId('replay-analysis-export')).toBeDisabled()
  await expect(bloodRow.getByTestId('replay-analysis-remove')).toBeDisabled()
  // 牌谱本身仍在（行还在、导出牌谱仍可用）
  await expect(bloodRow.getByTestId('replay-export')).toBeEnabled()

  // ── 2e. 导入往返（§9.5、§10.7）：自包含分析包能把删掉的分析区完整变回来 ──
  await page.setInputFiles('[data-testid="replay-analysis-import-input"]', analysisPath!)
  await expect(page.getByTestId('replay-hint')).toContainText('已导入分析包')
  await expect(bloodRow.getByTestId('replay-analysis-status')).toHaveText('分析：完整')
  // 「自包含」不能只是文件里有字段：导入回来的记录必须真的能重跑到同一结束状态（§10.6）
  const importedReplays = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lianhua-guangma-analysis')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const blocks = await new Promise<Array<{ sequence: number; codec: string; rawBytes: number; storedBytes: number; parts: number; checksum: string; payload: Uint8Array }>>((resolve, reject) => {
      const tx = db.transaction('blocks', 'readonly')
      const request = tx.objectStore('blocks').getAll()
      request.onsuccess = () => resolve(request.result as never)
      request.onerror = () => reject(request.error)
    })
    db.close()
    const { decodeAnalysisBlock } = await import('/src/game/replay/analysis/codec.ts')
    const { replayReproduction } = await import('/src/game/replay/analysis/replayReproduction.ts')
    const gathered: Array<{ tag: string; value: Record<string, unknown> }> = []
    for (const block of blocks.sort((a, b) => a.sequence - b.sequence)) {
      const decoded = await decodeAnalysisBlock({
        sequence: block.sequence, codec: block.codec as 'gzip' | 'raw', rawBytes: block.rawBytes,
        storedBytes: block.storedBytes, checksum: block.checksum, parts: block.parts, payload: new Uint8Array(block.payload),
      })
      if (decoded.parts) gathered.push(...(decoded.parts as never))
    }
    const reproductions = gathered.filter(part => part.tag === 'reproduction').map(part => part.value) as Array<{ commands?: unknown[] }>
    return reproductions.map(record => {
      const result = replayReproduction({ reproduction: record as never, commands: (record.commands ?? []) as never })
      return { ok: result.ok, progress: `${result.submitted}/${result.recorded}`, kindMismatches: result.kindMismatches, reason: result.reason }
    })
  })
  console.log(`[analysis] 导入后复现：${importedReplays.map(entry => `${entry.progress}${entry.ok ? ' ok' : ''}`).join('  ')}`)
  expect(importedReplays.length, '导入后应有全部四局的复现数据').toBe(4)
  for (const entry of importedReplays) {
    expect(entry.reason, '导入回来的记录必须能复现（自包含不是"有字段"就够）').toBeNull()
    expect(entry.ok, `导入后复现应成功：${entry.progress}`).toBe(true)
    expect(entry.kindMismatches).toBe(0)
  }

  // 牌谱往返：删除该场 → 用 2b 导出的文件导入回来（引用闭合，局数与事件流都在）
  page.once('dialog', (dialog) => void dialog.accept())
  await rowOf('莲花广麻').getByRole('button', { name: '删除' }).click()
  await expect(rows).toHaveCount(2)
  await expect(page.locator('.replay-list-count')).toContainText('已存 2 场')
  await page.setInputFiles('[data-testid="replay-import-input"]', downloadPath!)
  await expect(page.getByTestId('replay-hint')).toContainText('已导入牌谱')
  await expect(rows).toHaveCount(3)
  await expect(page.locator('.replay-list-count')).toContainText('已存 3 场')
  const importedRow = rowOf('莲花广麻')
  await expect(importedRow).toContainText(/\d+局 · [1-4]位/)
  // 这份牌谱自己记着"录制时分析没开"（analysisRecorded=false 随文件一起往返）⇒ 显示「未开启」；
  // 只有"没有该字段的旧录像"才该显示「缺少决策分析记录」（下面用去掉字段的副本验证）。
  await expect(importedRow.getByTestId('replay-analysis-status')).toHaveText('分析：未开启')
  // 再导一次同一文件：拒绝覆盖（不静默改用户的库）
  await page.setInputFiles('[data-testid="replay-import-input"]', downloadPath!)
  await expect(page.getByTestId('replay-hint')).toContainText('已存在同一场次')

  // 旧格式（没有 schemaVersion、没有 analysisRecorded）⇒ 可导入、观看，并标记「缺少决策分析记录」（§10.7）
  const legacyPayload = JSON.parse(await readFile(downloadPath!, 'utf8')) as {
    match: { id: string; analysisRecorded?: boolean }
    rounds: Array<{ id: string; matchId: string }>
    schemaVersion?: number
  }
  legacyPayload.match.id = 'legacy-import-e2e'
  delete legacyPayload.match.analysisRecorded
  delete legacyPayload.schemaVersion
  for (const round of legacyPayload.rounds) { round.matchId = 'legacy-import-e2e'; round.id = `legacy-import-e2e:${round.id}` }
  const legacyFile = `${fileURLToPath(new URL('../..', import.meta.url))}/tmp/replay-legacy-import.json`
  await writeFile(legacyFile, JSON.stringify(legacyPayload, null, 2))
  await page.setInputFiles('[data-testid="replay-import-input"]', legacyFile)
  await expect(page.getByTestId('replay-hint')).toContainText('旧格式牌谱')
  await expect(rows).toHaveCount(4)
  const legacyRow = rowOf('莲花广麻').nth(0)
  expect(await page.locator('.replay-row').filter({ hasText: '缺少决策分析记录' }).count(),
    '旧录像（无 analysisRecorded 字段）应标「缺少决策分析记录」').toBe(1)
  // 该行也能打开观看（旧格式照样能看牌谱）
  await legacyRow.getByRole('button', { name: '查看' }).click()
  await expect(page.getByTestId('replay-viewer')).toBeVisible({ timeout: 45_000 })
  await expect(page.locator('canvas.mahjong-scene')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('.replay-log-list button').first()).toBeVisible()
  await page.getByRole('button', { name: '← 返回大厅' }).click()
  await expect(page.locator('.replay-log-list button')).toHaveCount(0)
  // 清掉这份临时导入，保持后续用例的列表状态干净
  if (await page.getByTestId('replay-list').count() === 0) await page.getByTestId('open-replay').click()
  page.once('dialog', (dialog) => void dialog.accept())
  await rowOf('莲花广麻').first().getByRole('button', { name: '删除' }).click()
  await expect(rows).toHaveCount(3)

  // ── 2f. 版本高于本程序的牌谱：照常列出但明确提示（§9.5：不清空、不静默按旧规则渲染）──
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      const request = indexedDB.open('lianhua-guangma-replay')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
    })
    if (!db) return
    const matches = await new Promise<Array<Record<string, unknown>>>((resolve) => {
      const tx = db.transaction('matches', 'readonly')
      const request = tx.objectStore('matches').getAll()
      request.onsuccess = () => resolve(request.result as never)
      request.onerror = () => resolve([])
    })
    const sample = matches[0]
    if (!sample) return
    // 直接往库里塞一条"未来版本"的记录：本程序不认识它的字段，但必须照常列出并提示
    await new Promise<void>((resolve) => {
      const tx = db.transaction('matches', 'readwrite')
      const request = tx.objectStore('matches').put({
        ...sample, id: 'future-version-e2e', schemaVersion: 99,
        rulesetName: '未来版本牌谱', matchName: '东风场', startedAt: Number(sample.startedAt) + 1,
      })
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
    })
    db.close()
  })
  // 列表重新加载（关掉再打开）
  await page.getByRole('button', { name: '关闭' }).click()
  await page.getByTestId('open-replay').click()
  await expect(rows).toHaveCount(4)
  const futureRow = rowOf('未来版本牌谱')
  await expect(futureRow.getByTestId('replay-version-notice')).toContainText('高于本程序')
  await expect(futureRow.getByTestId('replay-version-notice')).toContainText('v99')
  // 旧记录不受影响：正常记录不显示版本提示
  expect(await rowOf('莲花广麻').getByTestId('replay-version-notice').count()).toBe(0)
  // 清掉这条注入记录
  page.once('dialog', (dialog) => void dialog.accept())
  await futureRow.getByRole('button', { name: '删除' }).click()
  await expect(rows).toHaveCount(3)
  await page.screenshot({ path: `${OUT}/01b-import-roundtrip.png` })

  const viewer = page.getByTestId('replay-viewer')
  async function openReplay(label: string) {
    // 列表可能已经打开（首次进入时就是打开的），只在关闭状态下点大厅入口。
    if (await page.getByTestId('replay-list').count() === 0) {
      await page.getByTestId('open-replay').click()
    }
    await expect(page.getByTestId('replay-list-rows')).toBeVisible()
    await rowOf(label).getByRole('button', { name: '查看' }).click()
    await expect(viewer).toBeVisible({ timeout: 45_000 })
    await expect(page.getByTestId('replay-list')).toHaveCount(0)
    await expect(page.locator('canvas.mahjong-scene')).toBeVisible({ timeout: 30_000 })
    await expect(page.locator('.table-loading')).toHaveCount(0, { timeout: 30_000 })
  }

  // ── 3. 血流回放：多次胡牌 + 无单一赢家的结算帧 + 按记录主题（大模型专属）──
  await openReplay('莲花麻将·血流')
  await expect(viewer).toHaveAttribute('data-table-theme', 'llm')
  await expect(page.locator('canvas.mahjong-scene')).toHaveAttribute('data-table-theme', 'llm')
  await expect(page.locator('.replay-title')).toContainText('莲花麻将·血流')
  await expect(page.locator('.replay-hand-rack .hand-tile-slot')).toHaveCount(14)
  await expect(page.locator('.replay-info-scores li')).toHaveCount(4)
  await expect(page.getByTestId('replay-wall-left')).toContainText('余')
  await expect(page.getByTestId('replay-turn')).toContainText('1巡')
  await expect(page.locator('.replay-log-list button').first()).toBeVisible()
  // 牌谱按类型分层：摸/打一定存在（血流一局可能整局无鸣牌甚至荒庄，故不断言重事件数量）
  await expect(page.locator('.replay-log-list button.kind-draw').first()).toBeVisible()
  await expect(page.locator('.replay-log-list button.kind-discard').first()).toBeVisible()
  await expect(page.locator('.replay-log-list button.kind-draw').first()).toContainText('摸')
  // 本家身份牌不得被牌谱面板压住（曾因复用实时牌桌的 .user-area 定位而被遮挡）
  const logBox = await page.locator('.replay-log-body').boundingBox()
  const identityBox = await page.locator('.replay-user .user-identity').boundingBox()
  expect(logBox).not.toBeNull()
  expect(identityBox).not.toBeNull()
  expect(identityBox!.x).toBeGreaterThanOrEqual(logBox!.x + logBox!.width - 1)
  expect(identityBox!.y + identityBox!.height).toBeLessThanOrEqual(720)
  // 无进度条、无主题切换入口
  await expect(page.locator('.replay-viewer input[type="range"]')).toHaveCount(0)
  await expect(page.locator('.replay-topbar select')).toHaveCount(0)
  await expect(viewer).toHaveAttribute('data-table-theme', 'llm')
  // 原生下拉弹层必须是深色方案：全局 color-scheme 是 only light，否则浅色选项在白底上看不清
  expect(await page.locator('.replay-round select').evaluate((el) => getComputedStyle(el).colorScheme)).toBe('dark')
  expect(await page.locator('.replay-speed select').evaluate((el) => getComputedStyle(el).colorScheme)).toBe('dark')
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/02-blood-flow-frame0.png` })
  // ── 3b. 信息盘默认收起（展开时会压住对家牌面），点击才展开四家分数 ──
  const infoToggle = page.getByTestId('replay-info-toggle')
  await expect(page.getByTestId('replay-info-body')).toBeHidden()
  await expect(infoToggle).toHaveAttribute('aria-expanded', 'false')
  // 顶栏折叠态只保留分数入口，本场数在展开面板中。
  await expect(infoToggle).toContainText('分数')
  await infoToggle.click()
  await expect(page.getByTestId('replay-info-body')).toBeVisible()
  await expect(infoToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('.replay-info-scores li')).toHaveCount(4)
  await page.screenshot({ path: `${OUT}/02a-info-expanded.png` })
  await infoToggle.click()
  await expect(page.getByTestId('replay-info-body')).toBeHidden()

  // ── 3c. 跳鸣牌节点：先找一局确实有鸣牌/和牌的，再验证按钮与键盘都只落在重事件上 ──
  const heavyRow = page.locator('.replay-log-list button[data-kind="meld"], .replay-log-list button[data-kind="win"]')
  const roundSelectBlood = page.locator('.replay-round select')
  const bloodRounds = byRuleset('lotus-blood-flow').rounds
  let heavyRoundFound = false
  for (let index = 0; index < bloodRounds && !heavyRoundFound; index += 1) {
    await roundSelectBlood.selectOption(String(index))
    heavyRoundFound = await heavyRow.count() > 0
  }
  // fixture 断言过整场 wins >= 4，因此必然存在这样的局
  expect(heavyRoundFound).toBe(true)

  const activeRow = page.locator('.replay-log-list button.active')
  const position = page.getByTestId('replay-turn').locator('i')
  await page.getByTestId('replay-next-action').click()
  await expect(activeRow).toHaveAttribute('data-kind', /meld|win/)
  const firstActionPosition = await position.textContent()
  await page.keyboard.press('Shift+ArrowRight')
  await expect(activeRow).toHaveAttribute('data-kind', /meld|win/)
  expect(await position.textContent()).not.toBe(firstActionPosition)
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(activeRow).toHaveAttribute('data-kind', /meld|win/)
  // 回到开局后再向后跳，应落到本局第一个重事件
  await page.keyboard.press('Home')
  await expect(page.getByTestId('replay-turn')).toContainText('1巡')
  await page.getByTestId('replay-next-action').click()
  await expect(activeRow).toHaveAttribute('data-kind', /meld|win/)
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${OUT}/02b-meld-jump.png` })
  await roundSelectBlood.selectOption('0')

  // 局末：血流没有单一赢家 → 横幅报「本局结束」
  await page.locator('.replay-log').click()
  await page.keyboard.press('End')
  await expect(page.getByTestId('replay-result')).toContainText('本局结束')
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/03-blood-flow-settled.png` })
  // 血流「盖楼」：局末应把本局每一次胡牌都码到赢家身边（复用实时那套牌堆渲染）
  const bloodFlowPiles = Number(await page.locator('canvas.mahjong-scene').getAttribute('data-blood-flow-piles'))
  expect(bloodFlowPiles, '局末应显示已盖楼层数').toBeGreaterThan(0)
  await expect(page.locator('canvas.mahjong-scene')).toHaveAttribute('data-blood-flow-effects', /\d+/)
  // 回退到开局：楼层随推进累积，开局时不应还留着后面的楼
  await page.keyboard.press('Home')
  await expect(page.locator('canvas.mahjong-scene')).toHaveAttribute('data-blood-flow-piles', '0')

  // ── 4. 莲花麻将回放：切局 / 单步 / 牌谱跳转 / 视角开关 ──
  await page.getByRole('button', { name: '← 返回大厅' }).click()
  await expect(viewer).toHaveCount(0)
  await openReplay('莲花麻将 · 东风场')
  await expect(viewer).toHaveAttribute('data-table-theme', 'rosewood')
  await expect(page.locator('.replay-title')).toContainText('莲花麻将')
  await expect(page.locator('.replay-hand-rack .hand-tile-slot')).toHaveCount(14)

  const positionAtStart = (await position.textContent()) ?? ''
  await page.getByRole('button', { name: '下一步' }).click()
  await expect(position).not.toHaveText(positionAtStart)
  await page.getByRole('button', { name: '上一步' }).click()
  await expect(position).toHaveText(positionAtStart)

  await page.keyboard.press('End')
  await expect(page.getByTestId('replay-result')).toBeVisible()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/04-lotus-settled.png` })

  await page.keyboard.press('Home')
  const entry = page.locator('.replay-log-list button').nth(6)
  await entry.click()
  await expect(entry).toHaveClass(/active/)
  await page.waitForTimeout(200)
  await page.screenshot({ path: `${OUT}/05-lotus-step.png` })

  const roundSelect = page.locator('.replay-round select')
  await expect(roundSelect.locator('option')).toHaveCount(byRuleset('lotus-legacy').rounds)
  await roundSelect.selectOption('1')
  const roundLabel = await roundSelect.locator('option').nth(1).innerText()
  await expect(page.locator('.replay-title')).toContainText(roundLabel)
  await expect(page.getByTestId('replay-turn')).toContainText('1巡')

  const toggle = page.locator('.replay-view-toggle')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(toggle).toHaveText('按当时所见')
  // 按当时所见：本家手牌仍在（自己始终看得到），只是不再全知
  expect(await page.locator('.replay-hand-rack .hand-tile-slot').count()).toBeGreaterThanOrEqual(13)
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${OUT}/06-lotus-concealed.png` })
  await toggle.click()
  await expect(toggle).toHaveText('全知视角')

  // ── 5. 莲花广麻回放 ──
  await page.getByRole('button', { name: '← 返回大厅' }).click()
  await openReplay('莲花广麻')
  await expect(viewer).toHaveAttribute('data-table-theme', 'jade')
  await expect(page.locator('.replay-title')).toContainText('莲花广麻')
  await page.getByRole('button', { name: '下一步' }).click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: `${OUT}/07-guangma-step.png` })

  expect(errors).toEqual([])
})
