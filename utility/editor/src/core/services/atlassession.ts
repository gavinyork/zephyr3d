import type { ImageAtlasData, ImageAtlasPackSettings } from '@zephyr3d/scene';
import { formatImageAtlas, parseImageAtlas } from '@zephyr3d/scene';
import type { PackedAtlasImage } from '../../workers/atlas_images';
import type { CommandOrigin } from '../command';
import type { SessionFile } from './assetsession';
import { AssetSession, toCurrentPaths } from './assetsession';
import type { AtlasPixels } from './atlasregions';
import { checkRegions } from './atlasregions';

/** What a session does with image files */
export interface AtlasImageAccess {
  /** null if there is no such file */
  read(path: string): Promise<ArrayBuffer | null>;
  write(path: string, content: ArrayBuffer): Promise<void>;
  /** @param content - The content of the file if it is not the one that is saved */
  decode(path: string, content: ArrayBuffer | null): Promise<AtlasPixels>;
  /** Makes an image of the sources, with the borders and pivots of the regions there are */
  pack(data: ImageAtlasData, settings: ImageAtlasPackSettings): Promise<PackedAtlasImage>;
}

/** The atlas and which of its images belongs to it, see AtlasEditSession._images */
type Content = { data: ImageAtlasData; image: number };

/**
 * An image atlas being edited. The image packed for it is a part of what can be undone: it is written
 * when the atlas is saved.
 */
export class AtlasEditSession extends AssetSession {
  private _data: ImageAtlasData;
  private _selection: string[] = [];
  private readonly _access: AtlasImageAccess;
  /** Contents of the image there were since the atlas was opened, null for what is in the file */
  private readonly _images: (ArrayBuffer | null)[] = [null];
  private _image = 0;
  private _savedImage = 0;
  private _pixels: { key: string; pixels: Promise<AtlasPixels> } | null = null;
  private _imageVersion = 0;
  private _sourcesChanged = false;
  private constructor(file: SessionFile, access: AtlasImageAccess, data: ImageAtlasData, fileText: string) {
    super(file, toCurrentPaths(toText({ data, image: 0 })), fileText);
    this._access = access;
    this._data = data;
  }
  /** @throws If the file can not be read, or is no image atlas */
  static async load(file: SessionFile, access: AtlasImageAccess): Promise<AtlasEditSession> {
    const fileText = await file.readText();
    return new AtlasEditSession(file, access, parseImageAtlas(JSON.parse(fileText)), fileText);
  }
  /** The atlas. May be changed directly, followed by {@link AtlasEditSession.commit}. */
  get data(): ImageAtlasData {
    return this._data;
  }
  /** Names of the selected regions */
  get selection(): readonly string[] {
    return this._selection;
  }
  select(names: readonly string[]) {
    const known = new Set(this._data.regions.map(({ name }) => name));
    const next = [...new Set(names)].filter((name) => known.has(name));
    if (next.join('\n') !== this._selection.join('\n')) {
      this._selection = next;
      this.dispatchEvent('selection_changed');
    }
  }
  /** Gives a region another name, which must be free. Followed by {@link AtlasEditSession.commit}. */
  rename(name: string, to: string) {
    const region = this._data.regions.find((region) => region.name === name);
    if (region) {
      region.name = to;
      this._selection = this._selection.map((selected) => (selected === name ? to : selected));
    }
  }
  /** Is another one whenever the image looks different */
  get imageKey() {
    return `${this._image} ${this._imageVersion} ${this._data.image}`;
  }
  /** Whether images the atlas is packed from were changed since then */
  get sourcesChanged() {
    return this._sourcesChanged && !!this._data.pack;
  }
  /**
   * The image of the atlas
   * @throws If it can not be read
   */
  getPixels(): Promise<AtlasPixels> {
    const key = this.imageKey;
    if (this._pixels?.key !== key) {
      const pixels = this._data.image
        ? this._access.decode(this._data.image, this._images[this._image])
        : Promise.reject(new Error('The atlas has no image'));
      this._pixels = { key, pixels };
      pixels.catch(() => {});
    }
    return this._pixels!.pixels;
  }
  /**
   * Changes the atlas as one undo step. If that fails, nothing is changed.
   * @throws If a region is not in the image or two have the same name afterwards
   */
  edit<T>(desc: string, origin: CommandOrigin, change: (data: ImageAtlasData) => Promise<T> | T): Promise<T> {
    return this.exclusive(async () => {
      await this.record('Edit', 'user');
      const result = await this.change(desc, origin, async () => {
        const result = await change(this._data);
        checkRegions(this._data);
        return result;
      });
      this.select(this._selection);
      return result;
    });
  }
  /**
   * Puts another image in place of the one there is, to call in {@link AtlasEditSession.edit}
   *
   * @param png - Its content, if that is to be written when the atlas is saved
   */
  async setImage(path: string, width: number, height: number, png: ArrayBuffer | null = null) {
    if (png && path === this._data.image) {
      // To be able to go back to it after it was overwritten
      this._images[this._savedImage] ??= await this._access.read(path);
    }
    this._images.push(png);
    this._image = this._images.length - 1;
    this._data.image = path;
    this._data.size = [width, height];
  }
  /**
   * Packs the sources again, or for the first time, to call in {@link AtlasEditSession.edit}
   *
   * @param image - Path of the image to be made
   */
  async pack(image: string, settings: ImageAtlasPackSettings): Promise<void> {
    const { png, width, height, regions } = await this._access.pack(this._data, settings);
    await this.setImage(image, width, height, png);
    this._data.pack = settings;
    this._data.regions = regions;
    this._sourcesChanged = false;
  }
  /** To call when the image file may have been changed */
  async imageChanged(): Promise<void> {
    await this.exclusive(async () => {
      const content = this._images[this._image];
      if (content) {
        const now = await this._access.read(this._data.image);
        if (this._image !== this._savedImage || (now && equals(content, now))) {
          // The one shown is not in the file yet, or was just written there
          return;
        }
        // The file has something else now, and that is what belongs to the atlas
        this._images[this._image] = null;
      }
      this._imageVersion++;
      this.dispatchEvent('changed');
    });
  }
  /** To call when a source of the atlas was changed */
  noteSourcesChanged() {
    if (this._data.pack && !this._sourcesChanged) {
      this._sourcesChanged = true;
      this.dispatchEvent('changed');
    }
  }

  protected override getText() {
    return toText({ data: this._data, image: this._image });
  }
  protected override toFileText(content: object) {
    return formatImageAtlas((content as Content).data);
  }
  protected override fromFileText(fileText: string) {
    return toText({ data: parseImageAtlas(JSON.parse(fileText)), image: this._savedImage });
  }
  protected override getSelectedNames() {
    return [...this._selection];
  }
  protected override async show(text: string, selection: string[]) {
    const { data, image } = JSON.parse(text) as Content;
    this._data = data;
    this._image = image;
    const names = new Set(data.regions.map(({ name }) => name));
    this._selection = selection.filter((name) => names.has(name));
    this.dispatchEvent('replaced');
    this.dispatchEvent('selection_changed');
  }
  protected override async beforeSave(content: object) {
    const { data, image } = content as Content;
    const png = this._images[image];
    if (image !== this._savedImage && png) {
      await this._access.write(data.image, png);
    }
    this._savedImage = image;
  }
  protected override release() {
    this._selection = [];
    this._pixels = null;
    this._images.length = 0;
  }
}

const toText = (content: Content) => JSON.stringify(content);

function equals(a: ArrayBuffer, b: ArrayBuffer) {
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];
  return x.length === y.length && x.every((value, i) => value === y[i]);
}
