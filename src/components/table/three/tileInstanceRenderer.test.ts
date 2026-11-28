import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createTileInstanceRenderer } from './tileInstanceRenderer'

describe('tileInstanceRenderer', () => {
  it.each([260, 512])('updates tile matrices through capacity %i without silently truncating a tower', (capacity) => {
    const scene = new THREE.Scene()
    const geometry = new THREE.BoxGeometry(1, 1, 1)
    const atlasGeometry = geometry.clone()
    const material = new THREE.MeshBasicMaterial()
    scene.userData.tileBaseGeometry = geometry
    scene.userData.tileCapGeometry = geometry
    scene.userData.faceSide = material
    scene.userData.backMaterial = material
    scene.userData.tileSide = material
    scene.userData.tileBottom = material

    const renderer = createTileInstanceRenderer({
      capacity,
      scene,
      own: (resource) => resource,
      getAtlasMaterial: () => material,
      getAtlasCapGeometry: () => atlasGeometry,
      atlasCellUvFor: () => ({ u: 0, v: 0 }),
    })

    renderer.begin()
    const tile = renderer.add(
      new THREE.Vector3(),
      new THREE.Quaternion(),
      null,
    )
    renderer.finish()

    const baseMesh = scene.children[0] as THREE.InstancedMesh
    const baseVersion = baseMesh.instanceMatrix.version
    const capVersion = tile.capMesh.instanceMatrix.version
    baseMesh.instanceMatrix.clearUpdateRanges()
    tile.capMesh.instanceMatrix.clearUpdateRanges()

    renderer.set(
      tile.baseIndex,
      tile.capMesh,
      tile.capIndex,
      new THREE.Vector3(2, 3, 4),
      new THREE.Quaternion(),
      0.8,
    )

    expect(baseMesh.instanceMatrix.version).toBeGreaterThan(baseVersion)
    expect(tile.capMesh.instanceMatrix.version).toBeGreaterThan(capVersion)
    expect(baseMesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 16 }])
    expect(tile.capMesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 16 }])
    renderer.begin()
    for (let i = 0; i < capacity; i++) renderer.add(new THREE.Vector3(i, 0, 0), new THREE.Quaternion(), null)
    renderer.finish()
    expect(baseMesh.count).toBe(capacity)
    expect(baseMesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: capacity * 16 }])
    const last = new THREE.Matrix4()
    baseMesh.getMatrixAt(capacity - 1, last)
    expect(new THREE.Vector3().setFromMatrixPosition(last).x).toBe(capacity - 1)
    expect(() => renderer.add(new THREE.Vector3(), new THREE.Quaternion(), null)).toThrow('capacity exceeded')

    geometry.dispose()
    atlasGeometry.dispose()
    material.dispose()
  })

  it('reuses meshes and UV buffers across deal, draw and discard layouts', () => {
    const scene = new THREE.Scene()
    const geometry = new THREE.BoxGeometry(1, 1, 1)
    const atlasGeometry = geometry.clone()
    const material = new THREE.MeshBasicMaterial()
    scene.userData.tileBaseGeometry = geometry
    scene.userData.tileCapGeometry = geometry
    scene.userData.faceSide = material
    scene.userData.backMaterial = material
    scene.userData.tileSide = material
    scene.userData.tileBottom = material

    const renderer = createTileInstanceRenderer({
      scene,
      own: (resource) => resource,
      getAtlasMaterial: () => material,
      getAtlasCapGeometry: () => atlasGeometry,
      atlasCellUvFor: tile => ({ u: tile === 'east' ? .25 : .5, v: .75 }),
      markerFor: tile => tile === 'white' ? 'laizi' : false,
    })

    const position = new THREE.Vector3()
    const rotation = new THREE.Quaternion()
    renderer.begin()
    renderer.add(position, rotation, null)
    const firstFace = renderer.add(position, rotation, 'east')
    const marked = renderer.add(position, rotation, 'white')
    renderer.finish()
    const firstMeshes = [...scene.children]
    const firstAtlasUv = atlasGeometry.getAttribute('aUvOffset')

    renderer.begin()
    const face = renderer.add(position, rotation, 'm1')
    renderer.finish()

    expect(scene.children).toEqual(firstMeshes)
    expect(face.capMesh).toBe(firstFace.capMesh)
    expect(marked.capMesh.count).toBe(0)
    expect(atlasGeometry.getAttribute('aUvOffset')).toBe(firstAtlasUv)
    expect(firstAtlasUv.getX(face.capIndex)).toBe(.5)

    geometry.dispose()
    atlasGeometry.dispose()
    material.dispose()
  })
})
