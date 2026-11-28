import * as THREE from 'three'
import { isHorseForSeat, sortTilesWithJokers } from '../../../game/core/rules/tiles'
import { meldDisplayTiles, meldSourceTileIndex } from '../../../game/core/rules/rules'
import { addedKongTileOffset, TABLE_LAYOUT, meldTileCenter, discardTileLayout, meldTrackTransform, concealedMeldClear, concealedSideX } from '../../../game/core/presentation/tableLayout'
import { wallBreakIndexForDealer, wallStackSlot, wallTilePlacement, WALL_TOTAL } from '../../../game/core/rules/wallLayout'
import { splitWinningTile } from '../../../game/core/presentation/winEffect'
import type { TableActionEvent, TileType } from '../../../game/core/contracts/types'
import type { TileInstanceRenderer } from './tileInstanceRenderer'
import type { ResolvedTableProps, TableTransform } from './tableRenderTypes'
import { bloodFlowWinPiles } from './bloodFlowWinPile'
import { prefersReducedMotion } from '../../../game/core/presentation/winEffect'
import type { SourceTileEvent } from '../../../game/variants/lotus/bloodFlow/types'
import type { BloodFlowCue } from '../../../game/variants/lotus/bloodFlow/presentation'
import { sampleBloodFlowFlight, type FlightPose } from './bloodFlowTileFlight'
import type { createStaticTableScene } from './staticTableScene'

type TableScene = Pick<ReturnType<typeof createStaticTableScene>,
  'makeDimmedHorseTile' | 'makeGoldGlow' | 'makeGoldVerticalGlow'>

interface InstanceTween {
  motionKey: string
  baseIndex: number
  capIndex: number
  capMesh: THREE.InstancedMesh
  quat: THREE.Quaternion
  startedAt: number
  duration: number
}

interface DealTween extends InstanceTween {
  origin: THREE.Vector3
  target: THREE.Vector3
}

interface DiscardTween extends DealTween {
  elapsed: number
  lastFrameAt: number | null
}

interface MeldTween extends InstanceTween {
  baseX: number
  baseZ: number
  targetY: number
  extraY?: number
}

interface TableTilePresenterOptions {
  smoothDiscardFrames?: boolean
  projectOwnDraw?(point:{x:number;y:number}):THREE.Vector3|null
  props: Readonly<ResolvedTableProps>
  scene: THREE.Scene
  dynamicGroups: THREE.Object3D[]
  ownDynamic<T>(resource: T): T
  clearDynamicScene(): void
  makeFaceTile(tile: TileType): THREE.Group
  tableScene: TableScene
  tileInstances: TileInstanceRenderer
  tileLayerZ: number
  playAreaOffsetZ: number
  tileGapOffset: number
  pointGapOffset: number
  wallDealOriginY: number
  addWinEffect(): void
  addWinningDisplayTile(): void
}

export function createTableTilePresenter(options: TableTilePresenterOptions) {
  const { props, scene, dynamicGroups, ownDynamic, clearDynamicScene, makeFaceTile, tableScene } = options
  const { tileInstances } = options
  const TILE_LAYER_Z = options.tileLayerZ
  const PLAY_AREA_OFFSET_Z = options.playAreaOffsetZ
  const TILE_GAP_OFFSET = options.tileGapOffset
  const POINT_GAP_OFFSET = options.pointGapOffset
  const WALL_DEAL_ORIGIN_Y = options.wallDealOriginY
  const dealTweens: DealTween[] = []
  const meldTweens: MeldTween[] = []
  const discardTweens: DiscardTween[] = []
  const movingDiscard = { id: -1, position: new THREE.Vector3() }
  let wallHeadInstance: ReturnType<TileInstanceRenderer['add']> | null = null
  const hiddenPosition = new THREE.Vector3()
  const hiddenRotation = new THREE.Quaternion()
  let continuingDeals = new Map<string, DealTween>()
  let continuingMelds = new Map<string, MeldTween>()
  let continuingDiscards = new Map<string, DiscardTween>()
  let animatedDealSerial = -1
  let pendingDealAnimation = false
  let animatedFlipKey: string | null = null
  const sourceTransforms=new Map<string,FlightPose>(),drawnTransforms=new Map<number,FlightPose>(),addedTransforms=new Map<string,FlightPose>()
  const ownDrawScreens = new Map<string,{x:number;y:number}>()
  let sourceEpoch=''
  const flights:{recordId:string;sourceId:string;kind:SourceTileEvent['kind'];level:number;column:number;source:FlightPose;target:FlightPose;cue:BloodFlowCue;instance:ReturnType<TileInstanceRenderer['add']>;current:FlightPose}[]=[]
  let animatedDiscardId = -1
  let animatedTableActionId = -1
  let pendingTableActionAnimation: TableActionEvent | null = null
  const beginTableInstances = tileInstances.begin
  const addTableTile = tileInstances.add
  const finishTableInstances = tileInstances.finish
  const handFaceInstances: { seat: number; instance: ReturnType<TileInstanceRenderer['add']> }[] = []

function addConcealedHand(playerIndex) {
  if (playerIndex === 0) return
  const position = ['bottom', 'right', 'top', 'left'][playerIndex]
  const rawHand = props.players[playerIndex]?.hand ?? []
  const presentation = props.winPresentation?.winnerIndex === playerIndex
    ? props.winPresentation
    : null
  const displayedHand = splitWinningTile(rawHand, presentation).hand
  // 赢家：和牌张已移入胡牌区（splitWinningTile 移除），暗手按 split 后的张数显示，
  // 避免结算快照的 concealedTileCount（含和牌）让和牌在暗手与胡牌区重复出现（对齐单机）。
  const concealedCount = presentation
    ? displayedHand.length
    : (props.players[playerIndex]?.concealedTileCount ?? displayedHand.length)
  const total = Math.min(props.revealHands ? displayedHand.length : concealedCount, 14)
  const gap = TILE_GAP_OFFSET // 三家手牌间隙
  // 摸牌位：只要手牌比基准（13 - 3×非花副露数）多出一张，就把多出的那张视为「摸牌」并留间隙。
  // drawnTileIndex 有效时用它；否则取末张（本地/服务端都把摸的牌放在末尾）。
  const meldCount = (props.players[playerIndex]?.melds ?? []).filter((m) => m.type !== 'flower').length
  const baseHand = 13 - 3 * meldCount
  const rawDrawn = props.players[playerIndex]?.drawnTileIndex ?? -1
  const drawnTileIndex = rawDrawn >= 0 && rawDrawn < total
    ? rawDrawn
    : (displayedHand.length > baseHand ? displayedHand.length - 1 : -1)
  const layoutDrawnTileIndex = props.revealHands ? -1 : drawnTileIndex
  const drawnGap = .28
  const arrangedTotal = layoutDrawnTileIndex >= 0 ? total - 1 : total
  const melds = props.players[playerIndex]?.melds || []
  const revealedHand = props.revealHands ? sortTilesWithJokers(displayedHand, props.jokerTiles) : []
  // 牌面按每位玩家自身视角从左到右排列；副露固定在右手边，因此邻近副露的是字牌。
  const reverseRevealedFaces = position === 'top' || position === 'right' || melds.length > 0
  const exposedSpan = melds.reduce((span, meld, meldIndex) => {
    const laidTiles = meldDisplayTiles(meld)
    const sourceTileIndex = meldSourceTileIndex({ ...meld, tiles: laidTiles }, playerIndex)
    const meldSpan = laidTiles.reduce(
      (width, _, tileIndex) => width + (tileIndex === sourceTileIndex ? POINT_GAP_OFFSET : gap),
      0,
    )
    return span + meldSpan + (meldIndex > 0 ? TABLE_LAYOUT.groupGap : 0)
  }, 0)
  const animatedFromIndex = Math.max(0, total - (props.dealAnimation.count || 0))
  const dealThisHand = props.dealAnimation.playerIndex === playerIndex
  // 副露带逼近手牌（半个牌宽内）→ 手牌让位到副露带外侧；否则手牌保持居中。
  // 对家/左右三家统一此规则（本家不在此函数内处理）。meldClear = 手牌 index 0 的让位起点。
  const meldClear = melds.length ? concealedMeldClear(playerIndex, exposedSpan, arrangedTotal, gap) : null

  for (let index = 0; index < total; index += 1) {
    const faceIndex = reverseRevealedFaces ? total - 1 - index : index
    const face = props.revealHands ? revealedHand[faceIndex] : null
    const tileY = props.revealHands ? .28 : .56
    let x
    let z
    let rotationY
    if (position === 'top') {
      if (meldClear != null && layoutDrawnTileIndex >= 0) {
        const slot = index === layoutDrawnTileIndex ? 0 : index + 1
        x = meldClear + slot * gap + (index === layoutDrawnTileIndex ? 0 : drawnGap)
      } else if (meldClear != null) {
        x = meldClear + index * gap
      } else if (index === layoutDrawnTileIndex) {
        x = -(arrangedTotal - 1) / 2 * gap - gap - drawnGap
      } else {
        x = (index - (arrangedTotal - 1) / 2) * gap
      }
      // 对家固定使用远端后场，避免中后局牌河向后扩展时覆盖暗牌。
      // 对家手牌与副露共用同一条横线；副露增多时沿 x 轴让位。
      z = TABLE_LAYOUT.oppositeHandZ
      rotationY = props.revealHands ? Math.PI : 0
    } else {
      rotationY = props.revealHands
        ? (position === 'left' ? -Math.PI / 2 : Math.PI / 2)
        : (position === 'left' ? Math.PI / 2 : -Math.PI / 2)
      x = concealedSideX(position === 'left' ? 3 : 1)
      if (meldClear != null) {
        // 副露逼近手牌：手牌沿排布轴让位到副露带外侧，避开副露。
        // 下家（右）摸牌位在右侧（-z 顶端，与无副露时一致）；上家/其他摸牌位在手牌末尾。
        const isDrawn = index === layoutDrawnTileIndex
        z = position === 'right' && isDrawn
          ? meldClear - gap - drawnGap
          : meldClear + index * gap + (isDrawn ? drawnGap : 0)
      } else {
        const centeredZ = (index - (arrangedTotal - 1) / 2) * gap
        if (index === layoutDrawnTileIndex) {
          z = position === 'right'
            ? -(arrangedTotal - 1) / 2 * gap - gap - drawnGap
            : (arrangedTotal - 1) / 2 * gap + gap + drawnGap
        } else {
          z = centeredZ
        }
      }
    }
    const pos = new THREE.Vector3(x, tileY, z + TILE_LAYER_Z)
    if(index===drawnTileIndex)drawnTransforms.set(playerIndex,{x:pos.x,y:pos.y,z:pos.z,rotation:rotationY,tilt:props.revealHands?0:-Math.PI/2})
    // 暗手为背面朝玩家的立牌：makeHiddenTile 内部 body 绕 X 转 -90°，合批时折进实例矩阵。
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rotationY, 0))
    if (!props.revealHands) quat.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0)))
    const motionKey = `deal:${props.dealAnimation.serial}:${playerIndex}:${index}`
    const continuing = continuingDeals.get(motionKey)
    if (dealThisHand && index >= animatedFromIndex && (pendingDealAnimation || continuing)) {
      // 发牌从牌山 head 槽位（下一张要摸的牌所在处）飞出，而不是从中控台上方。
      const head = wallDrawHeadPos()
      const origin = continuing?.origin ?? new THREE.Vector3(head.x, WALL_DEAL_ORIGIN_Y, head.z)
      const inst = addTableTile(pos, quat, face, 1, origin)
      dealTweens.push({
        motionKey,
        baseIndex: inst.baseIndex,
        capIndex: inst.capIndex,
        capMesh: inst.capMesh,
        origin,
        target: pos.clone(),
        quat,
        startedAt: continuing?.startedAt ?? performance.now(),
        duration: props.dealAnimation.count === 4 ? 230 : 125,
      })
    } else {
      const instance = addTableTile(pos, quat, face)
      if (import.meta.env.DEV && props.revealHands) handFaceInstances.push({ seat: playerIndex, instance })
    }
  }
}


function discardTransform(playerIndex:number, index:number) {
  return discardTileLayout(playerIndex,index)
}

// 出牌动画的起点 = 各家手牌位置（牌从手牌方向飞向牌河）。
// 本家为底部 2D 手牌（屏幕底部 → 近桌沿），其余三家为各自立牌手牌中心。
function discardSourcePos(playerIndex) {
  if (playerIndex === 0) return new THREE.Vector3(0, .56, 8.5)
  if (playerIndex === 1) return new THREE.Vector3(concealedSideX(1), .56, -2.15)
  if (playerIndex === 2) return new THREE.Vector3(0, .56, -10.7)
  return new THREE.Vector3(concealedSideX(3), .56, -1.0)
}

function addDiscards(playerIndex) {
  const discards = props.players[playerIndex]?.discards || []
  discards.forEach((tileName, index) => {
    const highlighted = props.lastDiscard?.from === playerIndex && index === discards.length - 1
    const transform = discardTransform(playerIndex, index)
    const y = highlighted ? .48 : .28
    // 牌河保持原位（不与手牌一起向本家偏移）
    const pos = new THREE.Vector3(transform.x, y, transform.z + PLAY_AREA_OFFSET_Z)
    const source=props.bloodFlowSourceEvent
    if(highlighted&&source?.kind==='discard'&&(source.seat-(props.localSeat??0)+4)%4===playerIndex&&source.tile===tileName)
      sourceTransforms.set(source.id,{x:pos.x,y:pos.y,z:pos.z,rotation:transform.rotation})
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, transform.rotation, 0))
    // 最新一张弃牌：从手牌方向飞向牌河（带弧度 + 落地微弹），其余牌直接放置。
    const isNewDiscard = highlighted && props.lastDiscard?.id !== animatedDiscardId
    const motionKey = `discard:${playerIndex}:${index}:${tileName}:${props.lastDiscard?.id}`
    const continuing = continuingDiscards.get(motionKey)
    if (isNewDiscard || continuing) {
      animatedDiscardId = props.lastDiscard?.id
      const origin = continuing?.origin ?? discardSourcePos(playerIndex)
      const inst = addTableTile(pos, quat, tileName, 1, origin)
      discardTweens.push({
        motionKey,
        baseIndex: inst.baseIndex,
        capIndex: inst.capIndex,
        capMesh: inst.capMesh,
        origin,
        target: pos.clone(),
        quat,
        startedAt: continuing?.startedAt ?? performance.now(),
        duration: 360,
        elapsed: continuing?.elapsed ?? 0,
        lastFrameAt: continuing?.lastFrameAt ?? null,
      })
    } else {
      addTableTile(pos, quat, tileName)
    }
    if (highlighted) {
      // 最新一张弃牌的高亮垫片保持独立 mesh（仅 1 张，无需合批）。
      const marker = new THREE.Mesh(
        scene.userData.discardHighlightGeometry,
        scene.userData.highlightMaterial,
      )
      marker.position.set(transform.x, y - .205, transform.z + PLAY_AREA_OFFSET_Z)
      marker.rotation.y = transform.rotation
      marker.receiveShadow = true
      scene.add(marker)
      dynamicGroups.push(marker)
    }
  })
}

function meldTransform(playerIndex: number, trackOffset: number): TableTransform {
  return meldTrackTransform(playerIndex, trackOffset)
}

function alignMeldBottom(transform: TableTransform, playerIndex: number, rotated: boolean): TableTransform {
  if (!rotated) return transform
  // 牌面尺寸为 .72 x 1.02；横置后朝玩家方向缩短 .135，中心外移一半即可底边对齐。
  const edgeCompensation = .135
  if (playerIndex === 0) transform.z += edgeCompensation
  else if (playerIndex === 1) transform.x += edgeCompensation
  else if (playerIndex === 2) transform.z -= edgeCompensation
  else transform.x -= edgeCompensation
  return transform
}

function sourceTileRotationOffset(relativeSource: number) {
  // 来源牌长轴指向「出牌方」（国标麻将约定）：
  // - 下家（1，右侧出牌）→ +90°：长轴指向右侧
  // - 上家（3，左侧出牌）→ -90°：长轴指向左侧
  // - 对家（2）→ +90°：对家方向与副露带垂直，横摆后长轴只能指相邻一侧、指不到对家；保留近似
  if (relativeSource === 1) return Math.PI / 2
  if (relativeSource === 3) return -Math.PI / 2
  return Math.PI / 2
}

function addMelds(playerIndex) {
  const melds = props.players[playerIndex]?.melds || []
  let trackOffset = 0
  melds.forEach((meld, meldIndex) => {
    const motionPrefix = `meld:${playerIndex}:${meldIndex}:${meld.type}:${meld.tiles.join(',')}`
    const animatesThisMeld = pendingTableActionAnimation?.actorIndex === playerIndex
      && pendingTableActionAnimation?.meldIndex === meldIndex
    const laidTiles = meldDisplayTiles(meld)
    const sourceTileIndex = meldSourceTileIndex({ ...meld, tiles: laidTiles }, playerIndex)
    const relativeSource = ['peng', 'gang', 'chi'].includes(meld.type) && Number.isInteger(meld.from)
      ? (meld.from - playerIndex + 4) % 4
      : -1
    let sourcePlacement = null
    laidTiles.forEach((tileName, tileIndex) => {
      // 风杠（乱风杠）为亮明暗杠：四张全部亮出；普通暗杠首尾两张背朝上。
      const concealed = meld.type === 'angang' && !meld.windKong && (tileIndex === 0 || tileIndex === laidTiles.length - 1)
      const pointsToSource = tileIndex === sourceTileIndex
      const face = concealed ? null : tileName
      const tileSpan = pointsToSource ? POINT_GAP_OFFSET : TILE_GAP_OFFSET
      const centerOffset = meldTileCenter(trackOffset, tileSpan)
      const sourceRot = pointsToSource ? sourceTileRotationOffset(relativeSource) : 0
      const transform = alignMeldBottom(
        meldTransform(playerIndex, centerOffset),
        playerIndex,
        sourceRot !== 0,  // 仅横摆的来源牌需要底边对齐补偿
      )
      // 来源牌相对副露带基准旋转（长轴指向出牌方），其余牌保持副露带基准方向
      const rotationY = transform.rotation + sourceRot
      // 暗杠首尾两张背朝上：makeFaceDownTile 内部 body 绕 X 转 180° 并上抬 .13，合批时折进矩阵。
      const bodyOffsetY = concealed ? .13 : 0
      const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, rotationY, 0))
      if (concealed) quat.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI, 0, 0)))
      const pos = new THREE.Vector3(transform.x, .28 + bodyOffsetY, transform.z + TILE_LAYER_Z)
      if (pointsToSource) {
        sourcePlacement = {
          x: transform.x,
          z: transform.z,
          rotation: rotationY,
        }
      }
      const motionKey = `${motionPrefix}:${tileIndex}`
      const continuing = continuingMelds.get(motionKey)
      if (continuing || (animatesThisMeld && pendingTableActionAnimation.type !== 'added-gang')) {
        const inst = addTableTile(pos, quat, face, 1, new THREE.Vector3(pos.x, pos.y + .72, pos.z), .78)
        meldTweens.push({
          motionKey,
          baseIndex: inst.baseIndex,
          capIndex: inst.capIndex,
          capMesh: inst.capMesh,
          baseX: pos.x,
          baseZ: pos.z,
          targetY: .28,
          extraY: bodyOffsetY,
          quat,
          startedAt: continuing?.startedAt ?? performance.now(),
          duration: 430,
        })
      } else {
        addTableTile(pos, quat, face)
      }
      trackOffset += tileSpan
    })
    if(meld.type==='peng'&&sourcePlacement){
      const offset=addedKongTileOffset(playerIndex,TILE_GAP_OFFSET)
      addedTransforms.set(`${playerIndex}/${meld.tile}`,{x:sourcePlacement.x+offset.x,y:.28,z:sourcePlacement.z+offset.z+TILE_LAYER_Z,rotation:sourcePlacement.rotation})
    }
    if (meld.added && sourcePlacement) {
      // 补杠牌与原横牌同样横摆，平放在它靠牌桌中心的一侧，形成 T/L 形。
      const addedOffset = addedKongTileOffset(playerIndex, TILE_GAP_OFFSET)
      const pos = new THREE.Vector3(
        sourcePlacement.x + addedOffset.x,
        .28,
        sourcePlacement.z + addedOffset.z + TILE_LAYER_Z,
      )
      const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, sourcePlacement.rotation, 0))
      const motionKey = `${motionPrefix}:added`
      const continuing = continuingMelds.get(motionKey)
      if (continuing || (animatesThisMeld && pendingTableActionAnimation.type === 'added-gang')) {
        const inst = addTableTile(pos, quat, meld.tile, 1, new THREE.Vector3(pos.x, pos.y + .72, pos.z), .78)
        meldTweens.push({
          motionKey,
          baseIndex: inst.baseIndex,
          capIndex: inst.capIndex,
          capMesh: inst.capMesh,
          baseX: pos.x,
          baseZ: pos.z,
          targetY: pos.y,
          quat,
          startedAt: continuing?.startedAt ?? performance.now(),
          duration: 430,
        })
      } else {
        addTableTile(pos, quat, meld.tile)
      }
    }
    trackOffset += TABLE_LAYOUT.groupGap
  })
}

// 牌山断点：莲花麻将由开局翻精计算（翻精墩移出、两次骰子定开门），
// 现行玩法仍按骰子规则计算。
function resolveBreakIndex() {
  // wallBreakIndex 是房主维护的绝对物理牌墙坐标；牌桌上的玩家和牌山
  // 都要按当前客户端的绝对座位旋转到本地视角。每个座位占 17 墩 / 34 张牌。
  const base = props.wallBreakIndex ?? wallBreakIndexForDealer(props.diceValues, props.dealerIndex ?? 0)
  const localSeat = ((props.localSeat ?? 0) % 4 + 4) % 4
  return (base + localSeat * (WALL_TOTAL / 4)) % WALL_TOTAL
}

function resolveFlipStack() {
  if (props.flipStack == null) return null
  const localSeat = ((props.localSeat ?? 0) % 4 + 4) % 4
  return (props.flipStack + localSeat * (WALL_TOTAL / 8)) % (WALL_TOTAL / 2)
}

// 牌山 head 位置 = 下一张要摸的牌所在处：wall[0] 经 wallHeadDrawn 沿环顺时针推进。
function wallDrawHeadPos() {
  const headOffset = props.wallHeadDrawn ?? 0
  const breakIndex = resolveBreakIndex()
  if (props.flipStack != null) {
    const physical = wallPhysicalIndex(headOffset, breakIndex)
    const slot = wallStackSlot(Math.floor(physical / 2))
    return { x: slot.x, z: slot.z }
  }
  const { stackIndex } = wallTilePlacement(0, (breakIndex + headOffset) % WALL_TOTAL, props.wall?.length ?? 0, headOffset)
  const slot = wallStackSlot(stackIndex)
  return { x: slot.x, z: slot.z }
}

/**
 * 莲花麻将牌山张位映射：从 head 沿环推进 index 张，跳过翻精墩的 2 个物理张位，
 * 使翻精墩在环上留出空位（供指示牌翻出）。
 */
function wallPhysicalIndex(index: number, head: number): number {
  const flip = resolveFlipStack()
  if (flip == null) return (head + index) % WALL_TOTAL
  const skipA = flip * 2
  let physical = head
  while (physical === skipA || physical === skipA + 1) {
    physical = (physical + 1) % WALL_TOTAL
  }
  for (let step = 0; step < index; step += 1) {
    do { physical = (physical + 1) % WALL_TOTAL } while (physical === skipA || physical === skipA + 1)
  }
  return physical
}

/** 精指示牌：翻出牌面朝上，图案面与牌墙顶层表面平齐（不凸起）。
 * 翻精墩底层牌仍保留显示（视觉上牌山完整）；翻精阶段（openingStage==='flip'）指示牌从墙内升起。 */
function addFlipIndicator() {
  const flipStack = resolveFlipStack()
  if (flipStack == null) return
  const slot = wallStackSlot(flipStack)
  // 翻精墩底层牌保留在牌山上（背朝上，与周围牌墙一致）
  const baseQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, slot.rotationY, 0))
  baseQuat.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI, 0, 0)))
  addTableTile(new THREE.Vector3(slot.x, .41, slot.z), baseQuat, null)
  // 顶层牌：翻精前背朝上占位（补足 136 张牌山），翻精后翻出指示牌（面朝上）
  const tile = props.flipTile
  if (!tile) {
    addTableTile(new THREE.Vector3(slot.x, .88, slot.z), baseQuat, null)
    return
  }
  // 指示牌翻出：牌面朝上。面朝上的 base/cap 偏移与背朝上的牌墙方向相反：
  // 若沿用占位牌位置 y=.88，图案面顶面（y+.13+.17=1.18）会比牌墙顶层表面
  // （0.88+.06+.11=1.05）凸出 0.13；降到 y=.75 使图案面顶面（.75+.30=1.05）
  // 与牌墙第一层（顶层）平齐。
  const pos = new THREE.Vector3(slot.x, .75, slot.z)
  const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, slot.rotationY, 0))
  const motionKey = `flip:${flipStack}:${tile}`
  const continuing = continuingDeals.get(motionKey)
  if (props.openingStage === 'flip' && (animatedFlipKey !== motionKey || continuing)) {
    animatedFlipKey = motionKey
    // 从墙内（底层之下）升起，模拟「翻出来」
    const origin = continuing?.origin ?? new THREE.Vector3(slot.x, .1, slot.z)
    const inst = addTableTile(pos, quat, tile, 1, origin)
    dealTweens.push({
      motionKey,
      baseIndex: inst.baseIndex,
      capIndex: inst.capIndex,
      capMesh: inst.capMesh,
      origin,
      target: pos.clone(),
      quat,
      startedAt: continuing?.startedAt ?? performance.now(),
      duration: 520,
    })
  } else {
    addTableTile(pos, quat, tile)
  }
}

// 四边环状牌山（参考欢乐麻将）：wall[i] → 物理槽 (breakIndex + headOffset + i) % 136。
// 每墩 2 张上下叠，牌径向放置（长边指向桌中心），X-180° 翻转让绿色牌背朝上。
// headOffset = wallHeadDrawn（从牌头累计摸走的张数），使 head 顺时针推进（抓牌顺时针）；
// 开杠/红中从牌尾补张（pop）不计入，因此牌尾端会正确地随之缩短。
// 莲花麻将：翻精墩整体移出牌墙，牌墙张位跳过翻精墩，并在该墩翻出指示牌。
function addWall() {
  wallHeadInstance = null
  const tiles = props.wall || []
  if (!tiles.length) return
  const breakIndex = resolveBreakIndex()
  const headOffset = props.wallHeadDrawn ?? 0
  const hasFlip = props.flipStack != null
  tiles.forEach((_, index) => {
    const { stackIndex, layer } = hasFlip
      ? (() => {
        const tailDrawn = Math.max(0, WALL_TOTAL - 2 - headOffset - tiles.length)
        // 补走一张顶层牌后，同墩剩余的底层牌仍应留在原物理张位。
        const physicalIndex = tailDrawn % 2 === 1 && index === tiles.length - 1 ? index + 1 : index
        const physical = wallPhysicalIndex(headOffset + physicalIndex, breakIndex)
        return {
          stackIndex: Math.floor(physical / 2),
          layer: 1 - (physical % 2),
        }
      })()
      : wallTilePlacement(index, (breakIndex + headOffset) % WALL_TOTAL, tiles.length, headOffset)
    const slot = wallStackSlot(stackIndex)
    const y = .41 + layer * .47
    const quat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, slot.rotationY, 0))
    // 背朝上：绕 X 转 180°，使 base 底面的牌背（backMaterial）朝上（与暗杠首尾一致）。
    quat.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI, 0, 0)))
    const instance = addTableTile(new THREE.Vector3(slot.x, y, slot.z), quat, null)
    if (index === 0) wallHeadInstance = instance
  })
  addFlipIndicator()
}

// 买马：胡牌后把 8 张马牌显示到赢家牌河里（续接在赢家弃牌河之后）。
// 中马按胡牌者相对庄家的座位判定；中马牌正常牌面 + 四周金光，未中使用清晰的低饱和哑光牌面。
function addHorses() {
  const horses = props.horses || []
  if (!horses.length) return
  const winnerIndex = props.winnerIndex
  if (winnerIndex < 0) return
  const relativeSeat = (((winnerIndex - props.dealerIndex) + 4) % 4) as 0 | 1 | 2 | 3
  const discardCount = props.players[winnerIndex]?.discards.length ?? 0
  horses.forEach((tile, index) => {
    const hit = isHorseForSeat(tile, relativeSeat)
    const transform = discardTransform(winnerIndex, discardCount + index)
    const pos = new THREE.Vector3(transform.x, .28, transform.z + PLAY_AREA_OFFSET_Z)
    const tileObj = hit ? makeFaceTile(tile) : tableScene.makeDimmedHorseTile(tile)
    tileObj.position.copy(pos)
    tileObj.rotation.y = transform.rotation
    scene.add(tileObj)
    dynamicGroups.push(tileObj)
    if (hit) {
      // 中马：四周金光（金色柔光晕铺在牌下方，光从牌底溢出）+ 一点向上的竖光。
      const glow = tableScene.makeGoldGlow()
      glow.position.set(transform.x, .09, transform.z + PLAY_AREA_OFFSET_Z)
      scene.add(glow)
      dynamicGroups.push(glow)
      const vGlow = tableScene.makeGoldVerticalGlow()
      // Sprite 中心：让光柱底部（亮端）落在牌顶附近
      vGlow.position.set(transform.x, .55 + .75, transform.z + PLAY_AREA_OFFSET_Z)
      scene.add(vGlow)
      dynamicGroups.push(vGlow)
    }
  })
}

function sourcePose(source:SourceTileEvent):FlightPose {
  // A new level can widen the public camera after the DOM draw tile was sampled.
  // Reproject its screen origin with that same camera before starting the shared flight.
  const screen = ownDrawScreens.get(source.id)
  const projected = screen ? options.projectOwnDraw?.(screen) : null
  if(projected) return {x:projected.x,y:projected.y,z:projected.z,rotation:0}
  const cached=sourceTransforms.get(source.id)
  if(cached)return cached
  const seat=(source.seat-(props.localSeat??0)+4)%4
  if(source.kind==='added-kong'){
    const added=addedTransforms.get(`${seat}/${source.tile}`)
    if(added)return {...added}
  }
  if(source.kind==='discard'){
    const t=discardTransform(seat,props.players[seat]?.discards.length??0)
    return {x:t.x,y:.28,z:t.z+PLAY_AREA_OFFSET_Z,rotation:t.rotation}
  }
  const drawn=drawnTransforms.get(seat)
  if(seat!==0&&drawn)return {...drawn}
  const p=discardSourcePos(seat)
  return {x:seat===0?5.8:p.x,y:p.y,z:p.z,rotation:seat*Math.PI/2,tilt:seat===0?0:-Math.PI/2}
}
function rebuildTableTiles() {
  if (!scene || !props.players.length || !scene.userData.tileImages) return
  const epoch=`${props.bloodFlowPresentationKey}/${props.localSeat}`
  // Rebind active motions to the newly built instances. Refreshing a snapshot
  // or a blood-flow overlay must not erase a normal discard/meld mid-flight.
  const now = performance.now()
  const retain = sourceEpoch === epoch && !props.revealHands
  const active = <T extends InstanceTween>(tweens: T[]) => new Map(
    (retain ? tweens.filter(t => now < t.startedAt + t.duration) : []).map(t => [t.motionKey, t]),
  )
  continuingDeals = active(dealTweens)
  continuingMelds = active(meldTweens)
  continuingDiscards = options.smoothDiscardFrames
    ? new Map((retain ? discardTweens : []).map(tween => [tween.motionKey, tween]))
    : active(discardTweens)
  pendingDealAnimation = props.dealAnimation.serial !== animatedDealSerial
  if (props.openingStage !== 'flip') animatedFlipKey = null
  if(epoch!==sourceEpoch){sourceEpoch=epoch;sourceTransforms.clear();ownDrawScreens.clear()}
  drawnTransforms.clear();addedTransforms.clear();flights.length=0
  handFaceInstances.length = 0
  clearDynamicScene()
  dealTweens.length = 0
  meldTweens.length = 0
  discardTweens.length = 0
  pendingTableActionAnimation = props.tableActionEvent?.id !== animatedTableActionId
    ? props.tableActionEvent
    : null
  beginTableInstances()
  for (let playerIndex = 0; playerIndex < 4; playerIndex += 1) {
    addConcealedHand(playerIndex)
    addDiscards(playerIndex)
    addMelds(playerIndex)
  }
  addWall()
  addHorses()
  const liveSource=props.bloodFlowSourceEvent
  if(liveSource){
    const own=props.bloodFlowOwnDraw
    if(own?.sourceId===liveSource.id) ownDrawScreens.set(liveSource.id,{x:own.x,y:own.y})
    const projected=own?.sourceId===liveSource.id?options.projectOwnDraw?.(own):null
    if(projected)sourceTransforms.set(liveSource.id,{x:projected.x,y:projected.y,z:projected.z,rotation:0})
    else if(!sourceTransforms.has(liveSource.id))sourceTransforms.set(liveSource.id,sourcePose(liveSource))
  }
  const hidden=new Set(props.bloodFlowHiddenRecords??[]),cue=props.bloodFlowCue
  for(const batch of props.bloodFlowBatches??[])if(!sourceTransforms.has(batch.source.id))sourceTransforms.set(batch.source.id,sourcePose(batch.source))
  // Pile tiles are public display references, independent from wall/discard accounting.
  // Rebuilds place current records directly; historical wins never replay here.
  for (const pile of bloodFlowWinPiles(props.bloodFlowBatches ?? [], props.localSeat ?? 0, props.bloodFlowCompact ?? false)) {
    for (const tile of pile.tiles) {
      const target={x:tile.x,y:tile.y,z:tile.z+TILE_LAYER_Z,rotation:tile.rotation}
      const flight=cue?.flights.find(f=>f.record.id===tile.record.id)
      if(hidden.has(tile.record.id)){
        if(!cue||!flight)continue
        const source=sourcePose(flight.source),current=sampleBloodFlowFlight(source,target,cue,performance.now(),prefersReducedMotion())
        const instance=addTableTile(new THREE.Vector3(current.x,current.y,current.z),new THREE.Quaternion().setFromEuler(new THREE.Euler(0,current.rotation,0)),tile.tile)
        flights.push({recordId:tile.record.id,sourceId:flight.source.id,kind:flight.source.kind,level:tile.level,column:tile.column,source,target,cue,instance,current})
      }else addTableTile(new THREE.Vector3(target.x,target.y,target.z),new THREE.Quaternion().setFromEuler(new THREE.Euler(0,tile.rotation,0)),tile.tile)
    }
  }
  finishTableInstances()
  animatedDealSerial = props.dealAnimation.serial
  // Sample the original timeline before this rebuilt frame is rendered, so the
  // tile neither snaps to its destination nor restarts from its origin.
  animate(now, new THREE.Vector3(), false)
  continuingDeals.clear(); continuingMelds.clear(); continuingDiscards.clear()
  if (pendingTableActionAnimation) animatedTableActionId = pendingTableActionAnimation.id
  pendingTableActionAnimation = null
  options.addWinEffect()
  options.addWinningDisplayTile()
}

  function animate(time: number, scratchVector: THREE.Vector3, presented = true) {
    for(const flight of flights){
      const p=sampleBloodFlowFlight(flight.source,flight.target,flight.cue,time,prefersReducedMotion());flight.current=p
      const q=new THREE.Quaternion().setFromEuler(new THREE.Euler(0,p.rotation,0)).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(p.tilt??0,0,0)))
      tileInstances.set(flight.instance.baseIndex,flight.instance.capMesh,flight.instance.capIndex,scratchVector.set(p.x,p.y,p.z),q,1)
    }
    const keepDeal = dealTweens.filter((tween) => {
      const progress = Math.min(1, (time - tween.startedAt) / tween.duration)
      const eased = 1 - (1 - progress) ** 3
      scratchVector.lerpVectors(tween.origin, tween.target, eased)
      tileInstances.set(tween.baseIndex, tween.capMesh, tween.capIndex, scratchVector, tween.quat, 1)
      return progress < 1
    })
    dealTweens.splice(0, dealTweens.length, ...keepDeal)
    const keepMeld = meldTweens.filter((tween) => {
      const progress = Math.min(1, Math.max(0, (time - tween.startedAt) / tween.duration))
      const settled = 1 - (1 - progress) ** 3
      const bounce = Math.sin(progress * Math.PI) * (1 - progress) * .16
      const y = THREE.MathUtils.lerp(tween.targetY + .72, tween.targetY, settled) + bounce + (tween.extraY ?? 0)
      scratchVector.set(tween.baseX, y, tween.baseZ)
      tileInstances.set(tween.baseIndex, tween.capMesh, tween.capIndex, scratchVector, tween.quat, THREE.MathUtils.lerp(.78, 1, settled))
      return progress < 1
    })
    meldTweens.splice(0, meldTweens.length, ...keepMeld)
    const smooth = options.smoothDiscardFrames
    const drawTime = smooth && presented && discardTweens.length ? performance.now() : 0
    const keepDiscard = discardTweens.filter((tween) => {
      // WebView 的 rAF 时间戳可能早于弃牌。移动端从实际提交的首帧起步，
      // 长帧后分步追赶，重绑实例时不消耗飞牌时间。
      if (smooth && presented) {
        if (tween.lastFrameAt !== null) tween.elapsed += Math.min(32, Math.max(0, drawTime - tween.lastFrameAt))
        tween.lastFrameAt = drawTime
      }
      const elapsed = smooth ? tween.elapsed : time - tween.startedAt
      const progress = Math.min(1, Math.max(0, elapsed / tween.duration))
      const eased = smooth ? progress * progress * (3 - 2 * progress) : 1 - (1 - progress) ** 3
      const arc = Math.sin(progress * Math.PI) * .32
      const bounce = Math.sin(progress * Math.PI) * (1 - progress) * .1
      scratchVector.lerpVectors(tween.origin, tween.target, eased)
      scratchVector.y = THREE.MathUtils.lerp(tween.origin.y, tween.target.y, eased) + arc + bounce
      tileInstances.set(tween.baseIndex, tween.capMesh, tween.capIndex, scratchVector, tween.quat, 1)
      if (smooth) {
        movingDiscard.id = animatedDiscardId
        movingDiscard.position.copy(scratchVector)
      }
      return progress < 1
    })
    discardTweens.splice(0, discardTweens.length, ...keepDiscard)
    return dealTweens.length + meldTweens.length + discardTweens.length + flights.length > 0
  }

  return { rebuild: rebuildTableTiles, animate, meldTransform, alignMeldBottom, sourceTileRotationOffset,
    removeWallHead() {
      if (!wallHeadInstance || props.wall.length < 3 || props.openingStage || props.revealHands || props.winEffect || props.winPresentation) return false
      // 本家手牌由 HUD 绘制，3D 只需移除原牌头及其接触阴影。
      const { baseIndex, capMesh, capIndex } = wallHeadInstance
      tileInstances.set(baseIndex, capMesh, capIndex, hiddenPosition, hiddenRotation, 0)
      wallHeadInstance = null
      return true
    },
    singleMovingDiscard() {
      return discardTweens.length === 1 && !dealTweens.length && !meldTweens.length && !flights.length ? movingDiscard : null
    },
    // 相机实验室读取真实实例几何的投影，供 HUD 遮挡验收；正式构建不采集手牌实例。
    handFaceScreenRects(camera: THREE.Camera) {
      camera.updateMatrixWorld()
      return handFaceInstances.map(({ seat, instance }) => {
        const { capMesh, capIndex } = instance
        capMesh.geometry.computeBoundingBox()
        const bounds = capMesh.geometry.boundingBox!, matrix = new THREE.Matrix4()
        capMesh.getMatrixAt(capIndex, matrix)
        const points: THREE.Vector3[] = []
        for (const x of [bounds.min.x, bounds.max.x]) for (const y of [bounds.min.y, bounds.max.y]) for (const z of [bounds.min.z, bounds.max.z]) {
          points.push(new THREE.Vector3(x, y, z).applyMatrix4(matrix).project(camera))
        }
        return { seat, left: Math.min(...points.map(p => (p.x + 1) / 2)), right: Math.max(...points.map(p => (p.x + 1) / 2)),
          top: Math.min(...points.map(p => (1 - p.y) / 2)), bottom: Math.max(...points.map(p => (1 - p.y) / 2)) }
      })
    },
    flightDebug:()=>flights.map(f=>({recordId:f.recordId,sourceId:f.sourceId,kind:f.kind,level:f.level,column:f.column,source:f.source,target:f.target,current:f.current})) }
}
