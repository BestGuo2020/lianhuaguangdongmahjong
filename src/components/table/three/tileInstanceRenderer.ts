import * as THREE from 'three'
import type { TileType } from '../../../game/core/contracts/types'
import type { TileMarker } from './tileMarker'

interface TileInstanceRendererOptions {
  capacity?: number
  scene: THREE.Scene
  own<T>(resource: T): T
  getAtlasMaterial(): THREE.Material
  getJokerAtlasMaterial?: () => THREE.Material
  getWildcardAtlasMaterial?: () => THREE.Material
  getLaiziAtlasMaterial?: () => THREE.Material
  getAtlasCapGeometry(): THREE.BufferGeometry
  atlasCellUvFor(tile: TileType): { u: number; v: number }
  markerFor?(tile: TileType): TileMarker
  /** 二次元接触阴影：传入牌下阴影所在的桌面 Y（如 0.075），为每张牌铺一块柔和贴片阴影。 */
  contactShadowY?: number
}

const TILE_BASE_OFFSET = new THREE.Matrix4().makeTranslation(0, -.06, 0)
const TILE_CAP_OFFSET = new THREE.Matrix4().makeTranslation(0, .13, 0)
export const CONTACT_SHADOW_QUAT = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0))
// 主光在左上（[-4,22,6]），接触阴影应偏向右后（+x、-z），而不是正中心对称的一圈。
export const CONTACT_SHADOW_OFFSET_X = 0.18
export const CONTACT_SHADOW_OFFSET_Z = -0.18

// 牌下柔和贴片阴影：中央平铺暗色矩形、四周模糊渐隐（贴片，不是径向圆圈）。
export function makeContactShadowTexture() {
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = 'rgba(0,0,0,.10)'
  ctx.filter = 'blur(14px)'
  const inset = size * .12
  ctx.fillRect(inset, inset, size - inset * 2, size - inset * 2)
  ctx.filter = 'none'
  return new THREE.CanvasTexture(canvas)
}

export function createTileInstanceRenderer(options: TileInstanceRendererOptions) {
  const capacity = options.capacity ?? 260
  const { scene, own } = options
  const meshes: THREE.InstancedMesh[] = []
  let baseMesh: THREE.InstancedMesh
  let backCapMesh: THREE.InstancedMesh
  let atlasCapMesh: THREE.InstancedMesh
  let markerCaps: Record<Exclude<TileMarker, false>, THREE.InstancedMesh>
  let shadowMesh: THREE.InstancedMesh | undefined
  let instanceCount = 0
  let building = false
  const matrix = new THREE.Matrix4()
  const scaleVector = new THREE.Vector3()
  const shadowMatrix = new THREE.Matrix4()
  const shadowPosition = new THREE.Vector3()

  function createMesh(geometry: THREE.BufferGeometry, material: THREE.Material | THREE.Material[], castsShadow = true) {
    const mesh = own(new THREE.InstancedMesh(geometry, material, capacity))
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    mesh.castShadow = castsShadow
    mesh.receiveShadow = castsShadow
    mesh.frustumCulled = false
    scene.add(mesh)
    meshes.push(mesh)
    return mesh
  }

  function createCap(topMaterial: THREE.Material, geometry: THREE.BufferGeometry) {
    const { tileSide, tileBottom } = scene.userData
    return createMesh(geometry, [tileSide, tileSide, topMaterial, tileBottom, tileSide, tileSide])
  }

  function createAtlasCap(topMaterial: THREE.Material, geometry: THREE.BufferGeometry) {
    geometry.setAttribute('aUvOffset', new THREE.InstancedBufferAttribute(new Float32Array(capacity * 2), 2)
      .setUsage(THREE.DynamicDrawUsage))
    return createCap(topMaterial, geometry)
  }

  function begin() {
    if (!baseMesh) {
      const { tileBaseGeometry, tileCapGeometry, faceSide, backMaterial, tileBottom } = scene.userData
      const atlasGeometry = options.getAtlasCapGeometry()
      const atlasMaterial = options.getAtlasMaterial()
      baseMesh = createMesh(tileBaseGeometry, [faceSide, faceSide, faceSide, backMaterial, faceSide, faceSide])
      backCapMesh = createCap(tileBottom, tileCapGeometry)
      atlasCapMesh = createAtlasCap(atlasMaterial, atlasGeometry)
      markerCaps = {
        joker: createAtlasCap(options.getJokerAtlasMaterial?.() ?? atlasMaterial, own(atlasGeometry.clone())),
        wildcard: createAtlasCap(options.getWildcardAtlasMaterial?.() ?? atlasMaterial, own(atlasGeometry.clone())),
        laizi: createAtlasCap(options.getLaiziAtlasMaterial?.() ?? atlasMaterial, own(atlasGeometry.clone())),
      }
      if (options.contactShadowY != null) {
        const texture = own(makeContactShadowTexture())
        const material = own(new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }))
        shadowMesh = createMesh(own(new THREE.PlaneGeometry(1.15, 1.45)), material, false)
        shadowMesh.renderOrder = 1
      }
    }
    building = true
    instanceCount = 0
    for (const mesh of meshes) mesh.count = 0
  }

  function updateMatrix(mesh: THREE.InstancedMesh, index: number, value: THREE.Matrix4) {
    mesh.setMatrixAt(index, value)
    // 重排时在 finish 合并整批范围，飞牌时只上传变更的实例。
    if (!building) {
      const attr = mesh.instanceMatrix
      attr.addUpdateRange(index * attr.itemSize, attr.itemSize)
      attr.needsUpdate = true
    }
  }

  function set(baseIndex: number, capMesh: THREE.InstancedMesh, capIndex: number, position: THREE.Vector3, quaternion: THREE.Quaternion, scale: number) {
    scaleVector.setScalar(scale)
    matrix.compose(position, quaternion, scaleVector)
    updateMatrix(baseMesh, baseIndex, matrix.multiply(TILE_BASE_OFFSET))
    matrix.compose(position, quaternion, scaleVector)
    updateMatrix(capMesh, capIndex, matrix.multiply(TILE_CAP_OFFSET))
    if (shadowMesh && options.contactShadowY != null) {
      shadowPosition.set(position.x + CONTACT_SHADOW_OFFSET_X, options.contactShadowY, position.z + CONTACT_SHADOW_OFFSET_Z)
      shadowMatrix.compose(shadowPosition, CONTACT_SHADOW_QUAT, scaleVector)
      updateMatrix(shadowMesh, baseIndex, shadowMatrix)
    }
  }

  function add(position: THREE.Vector3, quaternion: THREE.Quaternion, face: TileType | null, scale = 1, initialPosition: THREE.Vector3 | null = null, initialScale: number | null = null) {
    if (instanceCount >= capacity) throw new Error('Tile instance capacity exceeded')
    const baseIndex = instanceCount++
    const marker = face && options.markerFor?.(face)
    const capMesh = marker ? markerCaps[marker] : face ? atlasCapMesh : backCapMesh
    const capIndex = capMesh.count++
    if (face) {
      const uv = options.atlasCellUvFor(face)
      capMesh.geometry.getAttribute('aUvOffset').setXY(capIndex, uv.u, uv.v)
    }
    set(baseIndex, capMesh, capIndex, initialPosition ?? position, quaternion, initialScale ?? scale)
    return { baseIndex, capMesh, capIndex }
  }

  function finish() {
    building = false
    baseMesh.count = instanceCount
    if (shadowMesh) shadowMesh.count = instanceCount
    for (const mesh of meshes) {
      if (!mesh.count) continue
      for (const attr of [mesh.instanceMatrix, mesh.geometry.getAttribute('aUvOffset') as THREE.BufferAttribute | undefined]) {
        if (!attr) continue
        attr.clearUpdateRanges()
        attr.addUpdateRange(0, mesh.count * attr.itemSize)
        attr.needsUpdate = true
      }
    }
  }

  return { begin, add, set, finish }
}

export type TileInstanceRenderer = ReturnType<typeof createTileInstanceRenderer>
