import type { Nullable } from '@zephyr3d/base';
import { DRef } from '@zephyr3d/base';
import { RectsPacker } from '@zephyr3d/base';
import type { AbstractDevice, TextureFormat } from '../base_types';
import type { BaseTexture, Texture2D } from '../gpuobject';

/**
 * Information of a texture atlas
 * @public
 */
export interface AtlasInfo {
  atlasIndex: number;
  width: number;
  height: number;
  uMin: number;
  vMin: number;
  uMax: number;
  vMax: number;
}

/**
 * Texture atlas manager
 * @public
 */
export class TextureAtlasManager {
  /** @internal */
  protected static readonly ATLAS_WIDTH = 1024;
  /** @internal */
  protected static readonly ATLAS_HEIGHT = 1024;
  /** @internal */
  protected _packer: RectsPacker;
  /** @internal */
  protected _device: AbstractDevice;
  /** @internal */
  protected _binWidth: number;
  /** @internal */
  protected _binHeight: number;
  /** @internal */
  protected _rectBorderWidth: number;
  /** @internal */
  protected _linearSpace: boolean;
  /** @internal */
  protected _atlasList: DRef<Texture2D>[];
  /** @internal */
  protected _atlasInfoMap: Partial<Record<string, AtlasInfo>>;
  /** @internal */
  protected _atlasRestoreHandler: Nullable<(tex: BaseTexture) => void>;
  /**
   * Creates a new texture atlas manager instance
   * @param device - The render device
   * @param binWidth - Width of an atlas bin
   * @param binHeight - Height of an atlas bin
   * @param rectBorderWidth - Border width of an atlas
   * @param linearSpace - true if the texture space is linear
   */
  constructor(
    device: AbstractDevice,
    binWidth: number,
    binHeight: number,
    rectBorderWidth: number,
    linearSpace?: boolean
  ) {
    this._device = device;
    this._binWidth = binWidth;
    this._binHeight = binHeight;
    this._rectBorderWidth = rectBorderWidth;
    this._linearSpace = !!linearSpace;
    this._packer = new RectsPacker(this._binWidth, this._binHeight);
    this._atlasList = [];
    this._atlasInfoMap = {};
    this._atlasRestoreHandler = null;
  }
  /**
   * The texture restore handler callback function
   * This callback function will be called whenever the device has been restored
   */
  get atlasTextureRestoreHandler() {
    return this._atlasRestoreHandler;
  }
  set atlasTextureRestoreHandler(f) {
    this._atlasRestoreHandler = f;
  }
  /**
   * Gets the atlas texture of a given index
   * @param index - Index of the atlas bin
   * @returns Atlas texture for given index
   */
  getAtlasTexture(index: number) {
    return this._atlasList[index]?.get() ?? undefined;
  }
  /**
   * Width of each atlas bin in texels.
   */
  get binWidth() {
    return this._binWidth;
  }
  /**
   * Height of each atlas bin in texels.
   */
  get binHeight() {
    return this._binHeight;
  }
  /**
   * Border reserved around each packed rectangle in texels.
   */
  get rectBorderWidth() {
    return this._rectBorderWidth;
  }
  /**
   * Gets the information about specified atlas
   * @param key - Key of the atlas
   * @returns Information of the atlas
   */
  getAtlasInfo(key: string) {
    return this._atlasInfoMap[key] || null;
  }
  /**
   * Check if no atlas has been created
   * @returns true if no atlas has been created
   */
  isEmpty() {
    return this._atlasList.length === 0;
  }
  /**
   * Removes all created atlases
   */
  clear() {
    this._packer.clear();
    for (const tex of this._atlasList) {
      tex!.dispose();
    }
    this._atlasList = [];
    this._atlasInfoMap = {};
  }
  /**
   * Inserts a rectangle of a canvas to the atlas texture
   * @param key - Key of the atlas
   * @param ctx - The canvas context
   * @param x - x offset of the rectangle
   * @param y - y offset of the rectangle
   * @param w - width of the rectangle
   * @param h - height of the rectangle
   * @returns The atals info or null if insert failed
   */
  pushCanvas(key: string, ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number) {
    const info = this.reserve(key, w, h);
    if (info) {
      const [atlasX, atlasY] = this._getRegionOrigin(info);
      this.getAtlasTexture(info.atlasIndex)!.updateFromElement(ctx.canvas, atlasX, atlasY, x, y, w, h);
    }
    return info;
  }
  /**
   * Inserts a bitmap to the atlas texture
   * @param key - Key of the atlas
   * @param bitmap - The bitmap object
   * @returns The atals info or null if insert failed
   */
  pushBitmap(key: string, bitmap: ImageData | ImageBitmap) {
    const info = this.reserve(key, bitmap.width, bitmap.height);
    if (info) {
      const [atlasX, atlasY] = this._getRegionOrigin(info);
      const texture = this.getAtlasTexture(info.atlasIndex)!;
      if (bitmap instanceof ImageBitmap) {
        texture.updateFromElement(bitmap, atlasX, atlasY, 0, 0, bitmap.width, bitmap.height);
      } else {
        texture.update(new Uint8Array(bitmap.data.buffer), atlasX, atlasY, bitmap.width, bitmap.height);
      }
    }
    return info;
  }
  /**
   * Reserves a rectangle whose texels are supplied later by {@link TextureAtlasManager.updateRegion}.
   * Until then they are transparent black.
   * @param key - Key of the atlas
   * @param w - width of the rectangle
   * @param h - height of the rectangle
   * @returns The atlas info or null if the rectangle does not fit
   */
  reserve(key: string, w: number, h: number): Nullable<AtlasInfo> {
    const rc = this._packer.insert(w + 2 * this._rectBorderWidth, h + 2 * this._rectBorderWidth);
    if (!rc) {
      return null;
    }
    if (rc.binIndex === this._atlasList.length) {
      this._atlasList.push(new DRef(this._createAtlasTexture()));
    }
    const atlasX = rc.x + this._rectBorderWidth;
    const atlasY = rc.y + this._rectBorderWidth;
    const info: AtlasInfo = {
      atlasIndex: rc.binIndex,
      uMin: atlasX / this._binWidth,
      vMin: atlasY / this._binHeight,
      uMax: (atlasX + w) / this._binWidth,
      vMax: (atlasY + h) / this._binHeight,
      width: w,
      height: h
    };
    this._atlasInfoMap[key] = info;
    return info;
  }
  /**
   * Replaces the texels of an inserted or reserved rectangle
   * @param key - Key of the atlas
   * @param texels - RGBA8 texels of the whole rectangle
   * @returns false if there is no such rectangle
   */
  updateRegion(key: string, texels: Uint8Array<ArrayBuffer>) {
    const info = this.getAtlasInfo(key);
    const texture = info && this.getAtlasTexture(info.atlasIndex);
    if (!texture) {
      return false;
    }
    const [atlasX, atlasY] = this._getRegionOrigin(info);
    texture.update(texels, atlasX, atlasY, info.width, info.height);
    return true;
  }
  /** @internal */
  protected _createAtlasTexture() {
    const format: TextureFormat = 'rgba8unorm';
    const tex = this._device.createTexture2D(format, this._binWidth, this._binHeight, {
      mipmapping: false
    });
    if (!tex) {
      throw new Error(`Create 2D texture failed: ${format}-${this._binWidth}x${this._binHeight}`);
    }
    tex.update(new Uint8Array(tex.width * tex.height * 4), 0, 0, tex.width, tex.height);
    tex.restoreHandler = () => {
      tex.update(new Uint8Array(tex.width * tex.height * 4), 0, 0, tex.width, tex.height);
      this._atlasRestoreHandler?.(tex);
    };
    return tex;
  }
  /** @internal */
  private _getRegionOrigin(info: AtlasInfo) {
    return [Math.round(info.uMin * this._binWidth), Math.round(info.vMin * this._binHeight)] as const;
  }
}
