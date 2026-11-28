import { TILE_TYPES, isHorseForSeat, type HorseSeat } from './tiles'
import type { GamePlayer, Meld, ScoreDelta, TileType } from '../contracts/types'
import { matchingCount } from '../../shared/rules/tileTools'
import type { RuleSet, ScoreHandOptions, ScoreHandResult } from './ruleset'

export { matchingCount }

const STANDARD_TILES = TILE_TYPES.filter((tile) => tile !== 'white' && tile !== 'red')
const STANDARD_TILE_INDEX = new Map(STANDARD_TILES.map((tile, index) => [tile, index]))
const SUIT_SIZE = 9
const SUITED_TILE_COUNT = 3 * SUIT_SIZE
export const BASE_SCORE = 100

export function applyKongScore(players: GamePlayer[], kongPlayerIndex: number, type: 'discard' | 'concealed' | 'added', fromIndex: number | null = null) {
  const payers = type === 'discard'
    ? [fromIndex]
    : players.map((_, index) => index).filter((index) => index !== kongPlayerIndex)
  const payment = type === 'concealed' ? BASE_SCORE * 2 : BASE_SCORE
  const validPayers = payers.filter((payerIndex) => Number.isInteger(payerIndex) && payerIndex !== kongPlayerIndex) as number[]
  validPayers.forEach((payerIndex) => {
    players[payerIndex].score -= payment
    players[kongPlayerIndex].score += payment
  })
  const deltas: ScoreDelta[] = [
    { playerIndex: kongPlayerIndex, amount: payment * validPayers.length },
    ...validPayers.map((playerIndex) => ({ playerIndex, amount: -payment })),
  ]
  return deltas.filter(({ amount }) => amount !== 0)
}

export function applyWinScore(
  players: GamePlayer[],
  winnerIndex: number,
  points: number,
  payerIndex: number | null = null,
  // 广麻已取消庄家倍率（2026-09 用户定案，对齐《江西莲花广麻》文档）：
  // 庄家不再双付，参数仅为兼容 RuleSet 接口保留。
  _dealerIndex: number | null = null,
) {
  const payers = Number.isInteger(payerIndex)
    ? [payerIndex]
    : players.map((_, index) => index).filter((index) => index !== winnerIndex)
  let totalWon = 0
  payers.forEach((index) => {
    players[index].score -= points
    players[winnerIndex].score += points
    totalWon += points
  })
  return totalWon
}

function canMakeMelds(counts: Uint8Array, jokers: number, needed: number, first = 0): boolean {
  while (first < counts.length && counts[first] === 0) first++
  if (first === counts.length) return jokers === needed * 3
  if (needed <= 0) return false

  const tripletReal = Math.min(3, counts[first])
  if (3 - tripletReal <= jokers) {
    counts[first] -= tripletReal
    const matches = canMakeMelds(counts, jokers - (3 - tripletReal), needed - 1, first)
    counts[first] += tripletReal
    if (matches) return true
  }

  if (first >= SUITED_TILE_COUNT) return false
  const suitStart = first - first % SUIT_SIZE
  for (let start = Math.max(suitStart, first - 2); start <= Math.min(first, suitStart + SUIT_SIZE - 3); start++) {
    const a = Math.min(1, counts[start])
    const b = Math.min(1, counts[start + 1])
    const c = Math.min(1, counts[start + 2])
    const missing = 3 - a - b - c
    if (missing > jokers) continue
    counts[start] -= a
    counts[start + 1] -= b
    counts[start + 2] -= c
    const matches = canMakeMelds(counts, jokers - missing, needed - 1, first)
    counts[start] += a
    counts[start + 1] += b
    counts[start + 2] += c
    if (matches) return true
  }
  return false
}

function countHand(tiles: TileType[]) {
  const counts = new Uint8Array(STANDARD_TILES.length)
  let size = 0
  let jokers = 0
  for (const tile of tiles) {
    if (tile === 'red') continue
    size++
    if (tile === 'white') jokers++
    else {
      const index = STANDARD_TILE_INDEX.get(tile)
      if (index !== undefined) counts[index]++
    }
  }
  return { counts, size, jokers }
}

function canCompleteHand(counts: Uint8Array, jokers: number, neededMelds: number) {
  if (jokers >= 2 && canMakeMelds(counts, jokers - 2, neededMelds)) return true

  const minNaturals = Math.max(1, 2 - jokers)
  for (let index = 0; index < counts.length; index++) {
    for (let naturals = Math.min(2, counts[index]); naturals >= minNaturals; naturals--) {
      counts[index] -= naturals
      const matches = canMakeMelds(counts, jokers - (2 - naturals), neededMelds)
      counts[index] += naturals
      if (matches) return true
    }
  }
  return false
}

export function isWinningHand(tiles: TileType[], exposedMeldCount = 0) {
  const { counts, size, jokers } = countHand(tiles)
  const neededMelds = 4 - exposedMeldCount
  return size === neededMelds * 3 + 2 && canCompleteHand(counts, jokers, neededMelds)
}

export function waitingTiles(tiles: TileType[], exposedMeldCount = 0) {
  const { counts, size, jokers } = countHand(tiles)
  const neededMelds = 4 - exposedMeldCount
  if (size !== neededMelds * 3 + 1) return []

  // 每个候选只增减一个计数，递归返回时也恢复计数，供下一张候选复用。
  const waits: TileType[] = []
  for (let index = 0; index < counts.length; index++) {
    counts[index]++
    if (canCompleteHand(counts, jokers, neededMelds)) waits.push(STANDARD_TILES[index])
    counts[index]--
  }
  if (canCompleteHand(counts, jokers + 1, neededMelds)) waits.push('white')
  return waits
}

export function concealedKongs(tiles: TileType[]) {
  return TILE_TYPES.filter((tile) => tile !== 'red' && tile !== 'white' && matchingCount(tiles, tile) === 4)
}

export function canRobKong(tiles: TileType[], kongTile: TileType, exposedMeldCount = 0) {
  return isWinningHand([...tiles, kongTile], exposedMeldCount)
}

export function meldSourceTileIndex(meld: Meld, playerIndex: number) {
  if (!['peng', 'gang', 'chi'].includes(meld.type)) return -1

  // 吃牌的横置牌就是对方实际打出的那一张；来源座位只用于确定
  // 横置方向，不能用来推算顺子中应横置左、中、右哪一张。
  if (meld.type === 'chi') return meld.tiles.indexOf(meld.tile)

  if (!Number.isInteger(meld.from)) return -1
  const relativeSource = (meld.from - playerIndex + 4) % 4
  if (relativeSource === 1) return 0
  if (relativeSource === 2) return Math.min(1, meld.tiles.length - 1)
  if (relativeSource === 3) return meld.tiles.length - 1
  return -1
}

/**
 * 副露的桌面展示顺序。
 * 国标/日麻的吃牌只允许取上家弃牌，因此把吃来的牌横置在该副露左侧，
 * 再把手里的两张牌排在右侧；本项目副露轨道从玩家右手端向手牌方向排布，
 * 所以渲染数组中“左侧”对应最后一项。由于渲染数组会被从右向左落位，
 * 两张手牌也必须反向排列，才能在桌面上保持原本的牌面顺序。
 * meld.tiles 仍保留牌面组成顺序，便于规则计算。
 */
export function meldDisplayTiles(meld: Meld): TileType[] {
  const tiles = meld.added ? meld.tiles.slice(0, 3) : meld.tiles
  if (meld.type !== 'chi') return tiles
  const sourceIndex = tiles.indexOf(meld.tile)
  if (sourceIndex < 0) return tiles
  const companions = [...tiles.slice(0, sourceIndex), ...tiles.slice(sourceIndex + 1)].reverse()
  return [...companions, meld.tile]
}

export function drawHorses(wall: TileType[], amount = 8, seat: HorseSeat = 0) {
  // 广东麻将买马：胡牌后从牌头摸马（连取接下来要摸的牌），中马按胡牌者座位判定。
  const count = Math.min(amount, wall.length)
  const horses = wall.splice(0, count)
  return { horses, hits: horses.filter((tile) => isHorseForSeat(tile, seat)).length }
}

export function scoreHand({ noJoker = false, fourRed = false, kongBloom = false, horseHits = 0, robbedKong = false, redCount = 0 }: ScoreHandOptions): ScoreHandResult {
  const details: Array<{ label: string; multiplier?: number; points?: number }> = [
    { label: fourRed ? '四红中' : robbedKong ? '抢杠胡' : '自摸', multiplier: 1 },
  ]
  let multiplier = 1
  // 四红中固定 ×1：摸到即胡的特殊胡型，不叠无癞子/杠上开花（2026-09 用户定案，
  // 对齐《江西莲花广麻》文档：胡分 1 + 红中逐张加算）。广麻已取消庄家倍率。
  if (!fourRed) {
    if (noJoker) { multiplier *= 2; details.push({ label: '无癞子', multiplier: 2 }) }
    if (kongBloom) { multiplier *= 2; details.push({ label: '杠上开花', multiplier: 2 }) }
  }
  const horsePoints = horseHits * BASE_SCORE
  const redPoints = redCount * BASE_SCORE
  const totalMultiplier = multiplier + horseHits + redCount
  if (horseHits > 0) {
    details.push({ label: `中马 ${horseHits} 张`, points: horsePoints })
  }
  if (redCount > 0) {
    details.push({ label: `红中 ${redCount} 张`, points: redPoints })
  }
  // 中马与红中始终按张数加底分：底分 × 倍数 + 中马数 × 底分 + 红中数 × 底分。
  const points = multiplier * BASE_SCORE + horsePoints + redPoints
  return { multiplier, totalMultiplier, horsePoints, redPoints, points, details }
}

/**
 * The default Guangma ruleset. Keep the standalone exports above for callers
 * that predate ruleset injection; both paths execute the same implementation.
 */
export const CLASSIC_RULESET: RuleSet = {
  id: 'lotus-classic',
  baseScore: BASE_SCORE,
  flow: {
    mode: 'single-win',
    continueAfterWin: false,
    allowMultipleWinners: false,
  },
  win: {
    isWinningHand,
    waitingTiles,
    canRobKong,
    concealedKongs,
  },
  score: {
    scoreHand,
    applyKongScore,
    applyWinScore,
  },
  extension: {
    patternProviders: [],
    settlementHooks: [],
  },
}

export const DEFAULT_RULESET = CLASSIC_RULESET
