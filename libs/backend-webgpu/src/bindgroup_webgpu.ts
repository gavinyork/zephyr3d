import type {
  BufferCreationOptions,
  StructuredValue,
  TextureVideo,
  PBStructTypeInfo,
  BindGroupLayout,
  BaseTexture,
  TextureSampler,
  BindGroup,
  BindGroupLayoutEntry,
  GPUDataBuffer
} from '@zephyr3d/device';
import { GPUResourceUsageFlags } from '@zephyr3d/device';
import { WebGPUStructuredBuffer } from './structuredbuffer_webgpu';
import type { WebGPUBaseTexture } from './basetexture_webgpu';
import type { WebGPUTextureVideo } from './texturevideo_webgpu';
import type { WebGPUTextureSampler } from './sampler_webgpu';
import { WebGPUObject } from './gpuobject_webgpu';
import type { Immutable, Nullable, TypedArray } from '@zephyr3d/base';
import type { WebGPUDevice } from './device';
import type { WebGPUBuffer } from './buffer_webgpu';

/** GPU bind groups a bind group keeps for the resource sets it was last bound with */
const BIND_GROUP_CACHE_SIZE = 8;

export class WebGPUBindGroup extends WebGPUObject<GPUObjectBase> implements BindGroup {
  private readonly _layout: Immutable<BindGroupLayout>;
  private _entries: Nullable<GPUBindGroupEntry[]>;
  private _bindGroup: Nullable<GPUBindGroup>;
  private _buffers: WebGPUBuffer[];
  /** GPU buffer each of _buffers had when the GPU bind group was built, see _checkStale */
  private _boundBufferObjects: Nullable<GPUBuffer>[];
  private _textures: WebGPUBaseTexture[];
  private _createdBuffers: WebGPUBuffer[];
  private _videoTextures: Nullable<WebGPUTextureVideo[]>;
  private _dynamicOffsets: Nullable<number[]>;
  private _resources: {
    [name: string]:
      | [WebGPUBuffer, number, number]
      | WebGPUTextureVideo
      | [WebGPUBaseTexture, Nullable<GPUTextureView>]
      | GPUSampler;
  };
  private _version: number;
  private _bindGroupCache: Map<string, GPUBindGroup>;
  constructor(device: WebGPUDevice, layout: Immutable<BindGroupLayout>) {
    super(device);
    this._device = device;
    this._layout = layout;
    this._entries = null;
    this._bindGroup = null;
    this._dynamicOffsets = null;
    this._resources = {};
    this._buffers = [];
    this._boundBufferObjects = [];
    this._textures = [];
    this._createdBuffers = [];
    this._videoTextures = null;
    this._bindGroupCache = new Map();
    this._version = 0;
    for (const entry of this._layout.entries) {
      if (entry.buffer && entry.buffer.hasDynamicOffset) {
        if (!this._dynamicOffsets) {
          this._dynamicOffsets = [];
        }
        this._dynamicOffsets[entry.buffer.dynamicOffsetIndex] = 0;
      }
    }
  }
  get bindGroup() {
    this._checkStale();
    if (!this._bindGroup) {
      this._bindGroup = this._create();
    }
    return this._bindGroup;
  }
  get entries() {
    this._checkStale();
    if (!this._bindGroup) {
      this._bindGroup = this._create();
    }
    return this._entries;
  }
  getGPUId() {
    return `${this._device.gpuGetObjectHash(this.bindGroup!) ?? ''}`;
  }
  get bufferList() {
    return this._buffers;
  }
  get textureList() {
    return this._textures;
  }
  getVersion() {
    this._checkStale();
    return `${this.uid}:${this._version}`;
  }
  invalidate() {
    this._bindGroup = null;
    this._version++;
  }
  /**
   * Drops the GPU bind group if a bound buffer got a new GPU buffer since it was built: a
   * reload() recreates it under the same wrapper, which setBuffer() does not see as a change,
   * and the old one is destroyed.
   */
  private _checkStale() {
    if (this._bindGroup) {
      for (let i = 0; i < this._buffers.length; i++) {
        if (this._buffers[i].object !== this._boundBufferObjects[i]) {
          this.invalidate();
          return;
        }
      }
    }
  }
  getLayout(): Immutable<BindGroupLayout> {
    return this._layout;
  }
  getDynamicOffsets(): Nullable<Immutable<number[]>> {
    return this._dynamicOffsets;
  }
  getBuffer(name: string, nocreate = true) {
    return this._getBuffer(
      name,
      GPUResourceUsageFlags.BF_UNIFORM | GPUResourceUsageFlags.BF_STORAGE,
      nocreate
    );
  }
  setBuffer(name: string, buffer: GPUDataBuffer, offset?: number, bindOffset?: number, bindSize?: number) {
    const bindName = this._layout.nameMap?.[name] ?? name;
    for (const entry of this._layout.entries) {
      if (entry.name === bindName) {
        if (!entry.buffer) {
          console.error(`setBuffer() failed: resource '${name}' is not buffer`);
        } else {
          bindOffset = bindOffset ?? 0;
          bindSize = bindSize ?? (buffer ? Math.max(0, buffer.byteLength - bindOffset) : 0);
          const info = this._resources[entry.name] as [WebGPUBuffer, number, number];
          const bufferUsage =
            entry.buffer.type === 'uniform'
              ? GPUResourceUsageFlags.BF_UNIFORM
              : GPUResourceUsageFlags.BF_STORAGE;
          if (!buffer || !(buffer.usage & bufferUsage)) {
            console.error(
              `setBuffer() failed: buffer resource '${name}' must be type '${entry.buffer.type}'`
            );
          } else if (buffer !== info?.[0] || bindOffset !== info?.[1] || bindSize !== info?.[2]) {
            this._resources[entry.name] = [buffer as WebGPUBuffer, bindOffset, bindSize];
            this.invalidate();
          }
          if (entry.buffer.hasDynamicOffset) {
            this._dynamicOffsets![entry.buffer.dynamicOffsetIndex] = offset ?? 0;
          }
        }
        return;
      }
    }
    console.error(`setBuffer() failed: no buffer resource named '${name}'`);
  }
  setValue(name: string, value: StructuredValue) {
    const mappedName = this._layout.nameMap?.[name];
    if (mappedName) {
      this.setValue(mappedName, { [name]: value });
    } else {
      const buffer = this._getBuffer(
        name,
        GPUResourceUsageFlags.BF_UNIFORM | GPUResourceUsageFlags.BF_STORAGE,
        false
      );
      if (buffer) {
        if (!(buffer instanceof WebGPUStructuredBuffer)) {
          throw new Error(`BindGroup.setValue() failed: '${name}' is not structured buffer`);
        }
        if (typeof value === 'number') {
          throw new Error(`BindGroup.setValue() failed: cannot set ${value} to '${name}'`);
        }
        if ('BYTES_PER_ELEMENT' in value) {
          buffer.bufferSubData(0, value as TypedArray);
        } else {
          for (const k in value) {
            buffer.set(k, value[k]);
          }
        }
      } else {
        console.error(`setValue() failed: no uniform buffer named '${name}'`);
      }
    }
  }
  setRawData(name: string, byteOffset: number, data: TypedArray, srcPos?: number, srcLength?: number) {
    const mappedName = this._layout.nameMap?.[name];
    if (mappedName) {
      this.setRawData(mappedName, byteOffset, data, srcPos, srcLength);
    } else {
      const info = this._getBufferInfo(
        name,
        GPUResourceUsageFlags.BF_UNIFORM | GPUResourceUsageFlags.BF_STORAGE,
        false
      );
      if (info?.[0]) {
        // Relative to the bound range, so a bind group over a slice of a shared buffer is
        // written like one that owns its buffer
        info[0].bufferSubData(info[1] + byteOffset, data, srcPos, srcLength);
      } else {
        console.error(`set(): no uniform buffer named '${name}'`);
      }
    }
  }
  getTexture(name: string) {
    const entry = this._findTextureLayout(name);
    if (entry) {
      const t = this._resources[name] as [WebGPUBaseTexture, GPUTextureView];
      return t ? t[0] : null;
    } else {
      throw new Error(`getTexture() failed:${name} is not a texture`);
    }
  }
  setTextureView(
    name: string,
    value: BaseTexture,
    level?: number,
    face?: number,
    mipCount?: number,
    sampler?: Nullable<TextureSampler>
  ) {
    if (!value) {
      throw new Error(`WebGPUBindGroup.setTextureView() failed: invalid texture uniform value: ${value}`);
    }
    this._bindTextureView(
      name,
      value,
      () => (value as WebGPUBaseTexture).getView(level, face, mipCount),
      sampler
    );
  }
  /**
   * Binds one mip level of an array or cube texture across all its layers, as a
   * 2d-array view.
   * @internal
   */
  setTextureLayersView(name: string, value: BaseTexture, level: number, sampler?: Nullable<TextureSampler>) {
    if (!value) {
      throw new Error(
        `WebGPUBindGroup.setTextureLayersView() failed: invalid texture uniform value: ${value}`
      );
    }
    this._bindTextureView(name, value, () => (value as WebGPUBaseTexture).getLayersView(level), sampler);
  }
  private _bindTextureView(
    name: string,
    value: BaseTexture,
    getView: () => Nullable<GPUTextureView>,
    sampler?: Nullable<TextureSampler>
  ) {
    const entry = this._findTextureLayout(name);
    if (entry) {
      if (entry.externalTexture) {
        throw new Error(`WebGPUBindGroup.setTextureView() failed: video texture does not have view`);
      } else if (value.isTextureVideo()) {
        throw new Error(`WebGPUBindGroup.setTextureView() failed: invalid texture type`);
      }
      const t = this._resources[name] as [WebGPUBaseTexture, GPUTextureView];
      const view = getView();
      if (!t || t[1] !== view) {
        this._resources[name] = [value as WebGPUBaseTexture, view];
        this.invalidate();
      }
      if (entry.texture?.autoBindSampler) {
        const samplerEntry = this._findSamplerLayout(entry.texture.autoBindSampler);
        if (!samplerEntry || !samplerEntry.sampler) {
          throw new Error(
            `WebGPUBindGroup.setTextureView() failed: sampler entry not found: ${entry.texture.autoBindSampler}`
          );
        }
        const s = (
          !sampler || sampler.compare ? value.getDefaultSampler(false) : sampler
        ) as WebGPUTextureSampler;
        if (s.object !== this._resources[entry.texture.autoBindSampler]) {
          this._resources[entry.texture.autoBindSampler] = s.object!;
          this.invalidate();
        }
      }
      if (entry.texture?.autoBindSamplerComparison) {
        const samplerEntry = this._findSamplerLayout(entry.texture.autoBindSamplerComparison);
        if (!samplerEntry || !samplerEntry.sampler) {
          throw new Error(
            `WebGPUBindGroup.setTextureView() failed: sampler entry not found: ${entry.texture.autoBindSamplerComparison}`
          );
        }
        const s = (
          !sampler || !sampler.compare ? value.getDefaultSampler(true) : sampler
        ) as WebGPUTextureSampler;
        if (s.object !== this._resources[entry.texture.autoBindSamplerComparison]) {
          this._resources[entry.texture.autoBindSamplerComparison] = s.object!;
          this.invalidate();
        }
      }
    } else {
      throw new Error(`WebGPUBindGroup.setView() failed: no texture uniform named '${name}'`);
    }
  }
  setTexture(name: string, value: BaseTexture | TextureVideo, sampler?: Nullable<TextureSampler>) {
    if (!value) {
      throw new Error(`WebGPUBindGroup.setTexture() failed: invalid texture uniform value: ${value}`);
    } else {
      const entry = this._findTextureLayout(name);
      if (entry) {
        const t = this._resources[name];
        if (entry.externalTexture) {
          if (!value.isTextureVideo()) {
            throw new Error(
              `WebGPUBindGroup.setTexture() failed: invalid texture type of resource '${name}'`
            );
          }
          if (!t || t !== value) {
            if (t) {
              (t as WebGPUTextureVideo).removeBindGroupReference(this);
            }
            if (value) {
              (value as WebGPUTextureVideo).addBindGroupReference(this);
            }
            this._resources[name] = value as WebGPUTextureVideo;
            this.invalidate();
            this._videoTextures = [];
            for (const entry of this._layout.entries) {
              if (entry.externalTexture) {
                const tex = this._resources[entry.name] as WebGPUTextureVideo;
                if (tex && this._videoTextures.indexOf(tex) < 0) {
                  this._videoTextures.push(tex);
                }
              }
            }
          }
        } else {
          if (value.isTextureVideo()) {
            throw new Error(
              `WebGPUBindGroup.setTexture() failed: invalid texture type of resource '${name}'`
            );
          }
          const view = entry.storageTexture
            ? (value as WebGPUBaseTexture).getStorageView()
            : (value as WebGPUBaseTexture).getDefaultView();
          if (!entry.externalTexture && !view) {
            throw new Error('WebGPUBindGroup.setTexture() failed: create texture view failed');
          }
          // The view changes with the texture object, which a texture reallocates when
          // its format, size or mip count changes
          const bound = t as Nullable<[WebGPUBaseTexture, Nullable<GPUTextureView>]>;
          if (!bound || bound[0] !== value || bound[1] !== view) {
            this._resources[name] = [value as WebGPUBaseTexture, view];
            this.invalidate();
          }
        }
        const autoBindSampler = entry.texture?.autoBindSampler || entry.externalTexture?.autoBindSampler;
        if (autoBindSampler) {
          const samplerEntry = this._findSamplerLayout(autoBindSampler);
          if (!samplerEntry || !samplerEntry.sampler) {
            throw new Error(
              `WebGPUBindGroup.setTexture() failed: sampler entry not found: ${autoBindSampler}`
            );
          }
          const s = (
            !sampler || sampler.compare ? value.getDefaultSampler(false) : sampler
          ) as WebGPUTextureSampler;
          if (s.object !== this._resources[autoBindSampler]) {
            this._resources[autoBindSampler] = s.object!;
            this.invalidate();
          }
        }
        const autoBindSamplerComparison = entry.texture?.autoBindSamplerComparison;
        if (autoBindSamplerComparison) {
          const samplerEntry = this._findSamplerLayout(autoBindSamplerComparison);
          if (!samplerEntry || !samplerEntry.sampler) {
            throw new Error(
              `WebGPUBindGroup.setTexture() failed: sampler entry not found: ${autoBindSamplerComparison}`
            );
          }
          const s = (
            !sampler || !sampler.compare ? value.getDefaultSampler(true) : sampler
          ) as WebGPUTextureSampler;
          if (s.object !== this._resources[autoBindSamplerComparison]) {
            this._resources[autoBindSamplerComparison] = s.object!;
            this.invalidate();
          }
        }
      } else {
        throw new Error(`WebGPUBindGroup.setTexture() failed: no texture uniform named '${name}'`);
      }
    }
  }
  setSampler(name: string, value: TextureSampler) {
    const sampler = (value as WebGPUTextureSampler)?.object;
    if (!sampler) {
      console.error(`WebGPUBindGroup.setSampler() failed: invalid sampler uniform value: ${value}`);
    } else if (this._resources[name] !== sampler) {
      if (!this._findSamplerLayout(name)) {
        console.error(`WebGPUBindGroup.setSampler() failed: no sampler uniform named '${name}'`);
      } else {
        this._resources[name] = sampler;
        this.invalidate();
      }
    }
  }
  destroy() {
    this._device.gpuRemoveObjectHash(this._object!);
    this.invalidate();
    this._bindGroupCache.clear();
    this._resources = {};
    this._buffers = [];
    this._boundBufferObjects = [];
    this._textures = [];
    this._videoTextures = null;
    this._object = null;
    for (const buffer of this._createdBuffers) {
      buffer.dispose();
    }
    this._createdBuffers = [];
  }
  restore() {
    this.invalidate();
    this._bindGroupCache.clear();
    this._object = { label: '' };
  }
  isBindGroup(): this is BindGroup {
    return true;
  }
  /** @internal */
  updateVideoTextures() {
    this._videoTextures?.forEach((t) => {
      if (t.updateVideoFrame()) {
        this.invalidate();
      }
    });
  }
  /** @internal */
  private _findTextureLayout(name: string): Nullable<Immutable<BindGroupLayoutEntry>> {
    for (const entry of this._layout.entries) {
      if ((entry.texture || entry.storageTexture || entry.externalTexture) && entry.name === name) {
        return entry;
      }
    }
    return null;
  }
  /** @internal */
  private _findSamplerLayout(name: string): Nullable<Immutable<BindGroupLayoutEntry>> {
    for (const entry of this._layout.entries) {
      if (entry.sampler && entry.name === name) {
        return entry;
      }
    }
    return null;
  }
  /** @internal */
  private _getBuffer(name: string, usage: number, nocreate = false) {
    const info = this._getBufferInfo(name, usage, nocreate);
    return info?.[0] ?? null;
  }
  /** @internal */
  private _getBufferInfo(name: string, usage: number, nocreate = false) {
    const bindName = this._layout.nameMap?.[name] ?? name;
    for (const entry of this._layout.entries) {
      if (entry.buffer && entry.name === bindName) {
        const bufferUsage =
          entry.buffer.type === 'uniform'
            ? GPUResourceUsageFlags.BF_UNIFORM
            : GPUResourceUsageFlags.BF_STORAGE;
        if (!(usage & bufferUsage)) {
          return null;
        }
        let buffer = this._resources[entry.name] as [Nullable<WebGPUBuffer>, number, number];
        if (!nocreate && buffer?.[0]?.disposed) {
          buffer[0] = null;
          this.invalidate();
        }
        if ((!buffer || !buffer[0]) && !nocreate) {
          const options: BufferCreationOptions = {
            usage: bufferUsage === GPUResourceUsageFlags.BF_UNIFORM ? 'uniform' : undefined,
            storage: bufferUsage === GPUResourceUsageFlags.BF_STORAGE,
            dynamic: true
          };
          const gpuBuffer = this._device.createStructuredBuffer(
            entry.type as PBStructTypeInfo,
            options
          ) as WebGPUStructuredBuffer;
          buffer = [gpuBuffer, 0, gpuBuffer.byteLength];
          this._resources[entry.name] = buffer as [WebGPUBuffer, number, number];
          this._createdBuffers.push(gpuBuffer);
        }
        return buffer as [WebGPUBuffer, number, number];
      }
    }
    return null;
  }
  /** @internal */
  private _create() {
    let bindGroup: Nullable<GPUBindGroup> = null;
    this._entries = null;
    this._textures = [];
    this._buffers = [];
    this._boundBufferObjects = [];
    const entries = [] as GPUBindGroupEntry[];
    const entryHashes = [] as string[];
    let resourceOk = true;
    for (const entry of this._layout.entries) {
      const ge = { binding: entry.binding } as GPUBindGroupEntry;
      let hash = '';
      if (entry.buffer) {
        const buffer = this._getBufferInfo(
          entry.name,
          entry.buffer.type === 'uniform'
            ? GPUResourceUsageFlags.BF_UNIFORM
            : GPUResourceUsageFlags.BF_STORAGE,
          true
        );
        if (!buffer) {
          throw new Error(
            `Uniform buffer '${entry.name}' not exists, maybe you forgot settings some uniform values`
          );
        }
        if (this._buffers.indexOf(buffer[0]) < 0) {
          this._buffers.push(buffer[0]);
          this._boundBufferObjects.push(buffer[0].object);
        }
        ge.resource = {
          buffer: buffer[0].object!,
          offset: buffer[1],
          size: buffer[2]
        };
        // The GPU buffer's identity, not the wrapper's: reload() recreates the GPU buffer of
        // the same wrapper, and a cached bind group built on the old one must not match.
        hash = `(${this._device.gpuGetObjectHash(buffer[0].object!)}:${buffer[1]}:${buffer[2]})`;
        resourceOk = resourceOk && !!buffer[0].object;
      } else if (entry.texture || entry.storageTexture) {
        const t = this._resources[entry.name] as [WebGPUBaseTexture, GPUTextureView];
        if (!t) {
          console.error(`Missing texture in bind group: ${entry.name}`);
          resourceOk = false;
        } else {
          if (this._textures.indexOf(t[0]) < 0) {
            this._textures.push(t[0]);
          }
          ge.resource = t[1];
          hash = `(${this._device.gpuGetObjectHash(t[1])})`;
          resourceOk = resourceOk && !!t[1];
        }
      } else if (entry.externalTexture) {
        const t = this._resources[entry.name] as WebGPUTextureVideo;
        ge.resource = t.object!;
        hash = `(${t.uid})`;
        resourceOk = resourceOk && !!t.object;
      } else if (entry.sampler) {
        let sampler = this._resources[entry.name] as GPUSampler;
        if (!sampler && entry.sampler.staticOptions) {
          // Shared static sampler (withSampler declaration): created from the
          // declared configuration, never set through setTexture/setSampler.
          sampler = (this._device.createSampler(entry.sampler.staticOptions) as WebGPUTextureSampler).object!;
          this._resources[entry.name] = sampler;
        }
        ge.resource = sampler;
        hash = `(${this._device.gpuGetObjectHash(sampler)})`;
        resourceOk = resourceOk && !!sampler;
      }
      entries.push(ge);
      entryHashes.push(hash);
    }
    if (!resourceOk) {
      return null;
    }
    const bindGroupHash = entryHashes.join(':');
    bindGroup = this._bindGroupCache.get(bindGroupHash) ?? null;
    if (bindGroup) {
      // Most recently used last
      this._bindGroupCache.delete(bindGroupHash);
      this._bindGroupCache.set(bindGroupHash, bindGroup);
    } else {
      const layout = this._device.fetchBindGroupLayout(this._layout)[1];
      const descriptor: GPUBindGroupDescriptor = {
        layout: layout,
        entries
      };
      if (layout.label) {
        descriptor.label = `${layout.label}.bindgroup`;
      }
      bindGroup = this._device.gpuCreateBindGroup(descriptor);
      this._bindGroupCache.set(bindGroupHash, bindGroup);
      // Bounded: a resource replaced by a new one every frame would otherwise add an
      // entry per frame that is never hit again, each holding a GPU bind group.
      if (this._bindGroupCache.size > BIND_GROUP_CACHE_SIZE) {
        this._bindGroupCache.delete(this._bindGroupCache.keys().next().value!);
      }
    }
    if (!bindGroup) {
      console.error('Create bindgroup failed');
    }
    this._entries = entries;
    return bindGroup;
  }
}
