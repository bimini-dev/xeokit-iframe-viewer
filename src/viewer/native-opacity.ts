import type { SceneModelEntity, SceneModelMesh } from '@xeokit/xeokit-sdk';

type MeshOpacityInternals = SceneModelMesh & {
	_color: Uint8Array;
	_setOpacity(alpha: number, entityFlags: number): void;
};

const originalAlphas = new WeakMap<SceneModelEntity, readonly number[]>();

/**
 * Scale each mesh's native alpha. xeokit 2.6.114's public Entity.opacity getter reads only the
 * first mesh, and the setter overwrites every mesh. Use the SDK's own mesh update so its color
 * buffer and render-pass counts stay in sync. A factor of 1 restores the exact original bytes.
 */
export function applyNativeOpacityFactor(object: SceneModelEntity, factor: number): boolean {
	let alphas = originalAlphas.get(object);
	if (!alphas && factor === 1) return false;

	const meshes = object.meshes as unknown as readonly MeshOpacityInternals[];
	if (!alphas) {
		alphas = meshes.map((mesh) => mesh._color[3]);
		originalAlphas.set(object, alphas);
	}

	const { _flags } = object as SceneModelEntity & { _flags: number };
	let changed = false;
	for (const [index, mesh] of meshes.entries()) {
		const alpha = Math.floor(alphas[index] * factor);
		if (mesh._color[3] === alpha) continue;
		mesh._setOpacity(alpha, _flags);
		changed = true;
	}

	if (factor === 1) originalAlphas.delete(object);
	return changed;
}
