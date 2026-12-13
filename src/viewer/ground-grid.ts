import {
	buildGridGeometry,
	Mesh,
	PhongMaterial,
	VBOGeometry,
	type Scene
} from '@xeokit/xeokit-sdk';

const GRID_DIVISIONS = 24;
const GRID_MARGIN = 1.5;
const GRID_ALPHA_ON_LIGHT = 0.34;
const GRID_ALPHA_ON_DARK = 0.62;
const LIGHT_LINE = [1, 1, 1];
const DARK_LINE = [0.17, 0.19, 0.23];
const BRIGHTNESS_BREAKPOINT = 0.5;

/** A world-space reference at Y = 0, independent of picks, cuts and model bounds. */
export class GroundGrid {
	private mesh: Mesh | null = null;
	private material: PhongMaterial | null = null;

	constructor(private readonly scene: Scene) {}

	show(bounds: ArrayLike<number>, lightBackground: boolean): void {
		const span = Math.max(bounds[3] - bounds[0], bounds[5] - bounds[2]);
		if (!Number.isFinite(span) || span <= 0) {
			this.hide();
			return;
		}
		const centerX = bounds[0] + (bounds[3] - bounds[0]) / 2;
		const centerZ = bounds[2] + (bounds[5] - bounds[2]) / 2;
		const size = span * GRID_MARGIN;
		const snap = (value: number): number =>
			Math.round((value * GRID_DIVISIONS) / size) * (size / GRID_DIVISIONS);
		const mesh = this.mesh ?? this.createMesh();
		mesh.position = [snap(centerX), 0, snap(centerZ)];
		mesh.scale = [size, 1, size];
		mesh.visible = true;
		this.setContrast(lightBackground);
	}

	hide(): void {
		if (this.mesh) this.mesh.visible = false;
	}

	private setContrast(lightBackground: boolean): void {
		if (!this.material) return;
		this.material.emissive = lightBackground ? DARK_LINE : LIGHT_LINE;
		this.material.alpha = lightBackground ? GRID_ALPHA_ON_LIGHT : GRID_ALPHA_ON_DARK;
	}

	private createMesh(): Mesh {
		const config = buildGridGeometry({ size: 1, divisions: GRID_DIVISIONS });
		const geometry = new VBOGeometry(this.scene, config);
		this.material = new PhongMaterial(this.scene, {
			ambient: [0, 0, 0],
			diffuse: [0, 0, 0],
			specular: [0, 0, 0],
			emissive: DARK_LINE,
			alpha: GRID_ALPHA_ON_LIGHT,
			alphaMode: 'blend'
		});
		this.mesh = new Mesh(this.scene, {
			geometry,
			material: this.material,
			pickable: false,
			collidable: false,
			clippable: false
		});
		return this.mesh;
	}
}

export function isLightBackground(hex: string): boolean {
	const rgb = Number.parseInt(hex.slice(1), 16);
	const red = (rgb >> 16) & 255;
	const green = (rgb >> 8) & 255;
	const blue = rgb & 255;
	return (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255 >= BRIGHTNESS_BREAKPOINT;
}
