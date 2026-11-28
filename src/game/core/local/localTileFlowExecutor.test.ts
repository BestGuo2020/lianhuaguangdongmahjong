import { nextTick, watch } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import type { TileType } from '../contracts/types'
import { createLocalGameState } from './localGameState'
import { createLocalTileFlowExecutor } from './localTileFlowExecutor'

function setup(wall: TileType[], wait = () => Promise.resolve()) {
  const state = createLocalGameState()
  state.wall.value = wall
  state.wallHeadDrawn.value = 136 - wall.length
  state.phase.value = 'drawing'
  state.players.push({
    name: '本家', avatar: '', seat: 0, score: 1000, hand: ['m1'], discards: [],
    melds: [], redCount: 0, drawnTileIndex: -1,
  })
  const playSound = vi.fn()
  const executor = createLocalTileFlowExecutor({
    state,
    controllers: [],
    getTurnOrchestrator: () => ({
      markDrawSource: vi.fn(), clearDrawSource: vi.fn(), routeDiscard: vi.fn(),
      beginTurn: vi.fn(), offerNextClaim: vi.fn(), requestAddedKong: vi.fn(), isKongDraw: () => false,
    }),
    endDraw: vi.fn(), endGame: vi.fn(), showTableAction: vi.fn(), playSound,
    playSoundAndWait: vi.fn(async () => {}), later: vi.fn(() => 0), wait, stopCountdown: vi.fn(),
  })
  return { state, player: state.players[0], playSound, executor }
}

describe('本地广麻摸牌', () => {
  it('让牌桌一次收到牌头、手牌和摸牌位的更新', async () => {
    const { state, player, executor, playSound } = setup(['m2', 'p3', 's4'])
    const snapshots: number[][] = []
    const stop = watch([
      state.wallHeadDrawn,
      () => state.wall.value.length,
      () => player.hand.length,
      () => player.drawnTileIndex,
    ], snapshot => snapshots.push(snapshot))

    expect(await executor.drawFor(0)).toBe(true)
    await nextTick()
    stop()

    expect(snapshots).toEqual([[134, 2, 2, 1]])
    expect(player.hand).toEqual(['m1', 'm2'])
    expect(playSound).toHaveBeenCalledExactlyOnceWith('give.mp3', .7)
  })

  it('红中开花先更新副露，演出结束后再从牌尾补摸', async () => {
    let finishKong!: () => void
    const wait = () => new Promise<void>(resolve => { finishKong = resolve })
    const { state, player, executor } = setup(['red', 'm2', 'p3'], wait)

    const result = executor.drawFor(0)
    await nextTick()
    expect(player.melds).toEqual([{ type: 'flower', tile: 'red', tiles: ['red'] }])
    expect(player.hand).toEqual(['m1'])
    expect(state.wall.value).toEqual(['m2', 'p3'])

    finishKong()
    expect(await result).toBe(true)
    expect(player.hand).toEqual(['m1', 'm2'])
    expect(player.drawnTileIndex).toBe(1)
    expect(state.wall.value).toEqual(['p3'])
    expect(state.wallHeadDrawn.value).toBe(134)
  })
})
