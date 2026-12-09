import { SceneModel } from '@xeokit/xeokit-sdk';

type TextureConfig = Parameters<SceneModel['createTexture']>[0];
type TextureConfigWithCanvas = Omit<TextureConfig, 'image'> & {
	image?: HTMLImageElement | HTMLCanvasElement;
};

/** Work around xeokit 2.6.114's XKT v12 parser passing blob images to WebGL before they load. */
export function installXktTextureUpload(): void {
	// The SDK passes the image through to WebGL, which also accepts a canvas as a texture source.
	const createTexture = SceneModel.prototype.createTexture as (
		this: SceneModel,
		config: TextureConfigWithCanvas
	) => void;
	let placeholder: HTMLCanvasElement | undefined;

	SceneModel.prototype.createTexture = function (this: SceneModel, config: TextureConfig): void {
		const image = config.image;
		if (
			!(image instanceof HTMLImageElement) ||
			image.complete ||
			!image.src.startsWith('blob:') ||
			this.textures[config.id]
		) {
			createTexture.call(this, config);
			return;
		}

		// Texture sets need the texture immediately. A one-pixel canvas lets xeokit initialize it
		// with the correct sampler settings without submitting an undecoded image to WebGL.
		placeholder ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
		createTexture.call(this, { ...config, image: placeholder });

		// Finalization clears the lookup table, but the texture set retains this object.
		const created = this.textures[config.id];
		image.addEventListener(
			'load',
			() => {
				if (!created?.texture) return;
				created.texture.setImage(image);
				this.scene.glRedraw();
			},
			{ once: true }
		);
	};
}
