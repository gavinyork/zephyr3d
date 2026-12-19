import type { Disposable, GenericConstructor, Immutable, Nullable } from '@zephyr3d/base';
import { Vector2, Vector4 } from '@zephyr3d/base';
import type { AbstractDevice, Texture2D } from '@zephyr3d/device';
import type { BindGroup } from '@zephyr3d/device';
import type { BatchDrawable, DrawContext, Drawable } from './drawable';
import { ShaderHelper } from '../material';
import type { DrawableInstanceInfo, RenderQueue, RenderQueueRef } from './render_queue';
import type { Mesh, SceneNode } from '../scene';
import { MaterialVaryingFlags } from '../values';
import { getDevice } from '../app/api';

export interface IMixinDrawable {
  readonly objectColor: Vector4;
  getDrawableId(): number;
  pushRenderQueueRef(ref: RenderQueueRef): void;
  applyInstanceOffsetAndStride(renderQueue: RenderQueue, stride: number, offset: number): void;
  applyTransformUniforms(renderQueue: RenderQueue): void;
  applyTransformUniformsAll(): void;
  applyMaterialUniforms(instanceInfo: DrawableInstanceInfo): void;
  applyMaterialUniformsAll(): void;
  getObjectColor(): Vector4;
  updateState(): void;
  syncDrawableTransform(): void;
  bind(ctx: DrawContext, renderQueue: Nullable<RenderQueue>): void;
}

let _drawableId = 0;
const boneTextureSize = new Vector2();
const skinInfluenceInfo = new Vector4();
let defaultSkinInfluenceTexture: Nullable<Texture2D> = null;

const instanceBindGroupTransfromTags = new WeakMap<DrawableInstanceInfo, number>();
const drawableBindGroupTransfromTags = new WeakMap<BindGroup, number>();
/** Skin palette base last written to each instance data block or drawable bind group */
const instanceSkinPaletteBases = new WeakMap<DrawableInstanceInfo, number>();
const drawableSkinPaletteBases = new WeakMap<BindGroup, number>();

const bindGroupCache: Record<string, BindGroup[]> = {};
const usedBindGroups: WeakMap<BindGroup, string> = new WeakMap();

function fetchBindGroup(skinning: boolean, morphing: boolean, instancing: boolean) {
  const hash = `${instancing}:${morphing}:${skinning}`;
  const bindGroups = bindGroupCache[hash];
  let bindGroup: Nullable<BindGroup> = null;
  if (bindGroups && bindGroups.length > 0) {
    bindGroup = bindGroups.pop()!;
  } else {
    const layout = ShaderHelper.getDrawableBindGroupLayout(skinning, morphing, instancing);
    bindGroup = getDevice().createBindGroup(layout);
  }
  usedBindGroups.set(bindGroup, hash);
  return bindGroup;
}

function releaseBindGroup(bindGroup: Nullable<BindGroup>) {
  if (bindGroup) {
    const hash = usedBindGroups.get(bindGroup);
    if (hash) {
      usedBindGroups.delete(bindGroup);
      drawableBindGroupTransfromTags.delete(bindGroup);
      const bindGroups = bindGroupCache[hash];
      if (bindGroups) {
        bindGroups.push(bindGroup);
      } else {
        bindGroupCache[hash] = [bindGroup];
      }
    } else {
      bindGroup.dispose();
    }
  }
}

function getDefaultSkinInfluenceTexture() {
  let texture = defaultSkinInfluenceTexture;
  if (!texture) {
    texture = getDevice().createTexture2D('rgba32f', 1, 1, {
      mipmapping: false,
      samplerOptions: {
        minFilter: 'nearest',
        magFilter: 'nearest',
        mipFilter: 'none'
      }
    })!;
    texture.update(new Float32Array(4), 0, 0, 1, 1);
    defaultSkinInfluenceTexture = texture;
  }
  return texture;
}

export function mixinDrawable<
  T extends GenericConstructor<
    {
      getNode(): SceneNode;
    } & Disposable
  >
>(baseCls: T): T & { new (...args: any[]): IMixinDrawable } {
  const cls = class extends baseCls {
    private readonly _mdRenderQueueRef: RenderQueueRef[];
    private _mdDrawableBindGroup: Nullable<BindGroup>;
    private readonly _mdDrawableBindGroupInstanced: Map<RenderQueue, BindGroup>;
    private _mdDrawableBindGroupSkin: Nullable<BindGroup>;
    private _mdDrawableBindGroupMorph: Nullable<BindGroup>;
    private _mdDrawableBindGroupSkinMorph: Nullable<BindGroup>;
    private readonly _worldMatrixBuffer: Float32Array<ArrayBuffer>;
    private _framestampBuffer: Int32Array<ArrayBuffer>;
    private readonly _currentWorldMatrixBuffer: Float32Array<ArrayBuffer>;
    private readonly _prevWorldMatrixBuffer: Float32Array<ArrayBuffer>;
    private readonly _drawableId: number;
    private _objectColor: Nullable<Vector4>;
    private _nodeTransformTag: number;
    /** Stamp of the scene drawable update queue this drawable is waiting in, see UpdateQueue */
    _drawableQueueStamp: number;
    constructor(...args: any[]) {
      super(...args);
      this._drawableQueueStamp = 0;
      this._drawableId = ++_drawableId;
      this._objectColor = null;
      this._mdRenderQueueRef = [];
      this._mdDrawableBindGroup = null;
      this._mdDrawableBindGroupInstanced = new Map();
      this._mdDrawableBindGroupSkin = null;
      this._mdDrawableBindGroupMorph = null;
      this._mdDrawableBindGroupSkinMorph = null;
      this._worldMatrixBuffer = new Float32Array(4 * 9);
      this._framestampBuffer = new Int32Array(this._worldMatrixBuffer.buffer, 4 * 16);
      this._currentWorldMatrixBuffer = this._worldMatrixBuffer.subarray(0, 16);
      this._prevWorldMatrixBuffer = this._worldMatrixBuffer.subarray(20, 36);
      this._currentWorldMatrixBuffer.set(this.getNode().worldMatrix);
      this._framestampBuffer[0] = getDevice().frameInfo.frameCounter;
      this._framestampBuffer[1] = this._framestampBuffer[0];
      this._prevWorldMatrixBuffer.set(this.getNode().worldMatrix);
      this._nodeTransformTag = -1;
      this.getNode().on('transformchanged', () => {
        this.getNode().scene?.queueUpdateDrawable(this as unknown as Drawable);
      });
    }
    getDrawableId() {
      return this._drawableId;
    }
    getObjectColor(): Immutable<Vector4> {
      if (!this._objectColor) {
        const a = (this._drawableId & 0xff) / 255;
        const b = ((this._drawableId >>> 8) & 0xff) / 255;
        const g = ((this._drawableId >>> 16) & 0xff) / 255;
        const r = ((this._drawableId >>> 24) & 0xff) / 255;
        this._objectColor = new Vector4(r, g, b, a);
      }
      return this._objectColor;
    }
    pushRenderQueueRef(ref: RenderQueueRef) {
      this.renderQueueRefPrune();
      if (!this._mdRenderQueueRef.includes(ref)) {
        this._mdRenderQueueRef.push(ref);
      }
    }
    renderQueueRefPrune(force = false) {
      // Runs for every queue a drawable is pushed to, so the kept references are compacted in place
      // rather than spliced out one by one
      const refs = this._mdRenderQueueRef;
      const bindGroups = this._mdDrawableBindGroupInstanced;
      let numKept = 0;
      for (let i = 0; i < refs.length; i++) {
        const queueRef = refs[i];
        const ref = queueRef.ref;
        if (force || !queueRef.valid || ref.disposed) {
          const bindGroup = bindGroups.size > 0 ? bindGroups.get(ref) : undefined;
          if (bindGroup) {
            releaseBindGroup(bindGroup);
            bindGroups.delete(ref);
          }
        } else {
          refs[numKept++] = queueRef;
        }
      }
      if (numKept !== refs.length) {
        refs.length = numKept;
      }
    }
    applyInstanceOffsetAndStride(renderQueue: RenderQueue, stride: number, offset: number) {
      const drawableBindGroup = this.getDrawableBindGroup(getDevice(), true, renderQueue);
      drawableBindGroup.setValue(ShaderHelper.getInstanceDataStrideUniformName(), stride >> 2);
      drawableBindGroup.setValue(ShaderHelper.getInstanceDataOffsetUniformName(), offset >> 2);
    }
    applyTransformUniforms(renderQueue: RenderQueue) {
      const instanceInfo = renderQueue.getInstanceInfo(this as unknown as Drawable);
      const currentTag = this.getNode().transformTag;
      const paletteBase = (this as unknown as Drawable).getBoneMatrices()
        ? (this as unknown as Mesh).getSkinPaletteBase()
        : 0;
      if (instanceInfo) {
        const tag = instanceBindGroupTransfromTags.get(instanceInfo) ?? -1;
        if (tag !== currentTag || instanceSkinPaletteBases.get(instanceInfo) !== paletteBase) {
          // The unused z of the framestamp vector carries the skin palette base of the instance
          this._worldMatrixBuffer[18] = paletteBase;
          instanceInfo.bindGroup.bindGroup.setRawData(
            ShaderHelper.getInstanceDataUniformName(),
            instanceInfo.offset * 4,
            this._worldMatrixBuffer,
            0,
            36
          );
          instanceBindGroupTransfromTags.set(instanceInfo, currentTag);
          instanceSkinPaletteBases.set(instanceInfo, paletteBase);
        }
      } else {
        const drawableBindGroup = this.getDrawableBindGroup(getDevice(), false, renderQueue);
        if (drawableSkinPaletteBases.get(drawableBindGroup) !== paletteBase) {
          if ((this as unknown as Drawable).getBoneMatrices()) {
            drawableBindGroup.setValue(ShaderHelper.getSkinPaletteBaseUniformName(), paletteBase);
          }
          drawableSkinPaletteBases.set(drawableBindGroup, paletteBase);
        }
        const tag = drawableBindGroupTransfromTags.get(drawableBindGroup) ?? -1;
        if (tag !== currentTag) {
          drawableBindGroup.setValue(
            ShaderHelper.getWorldMatrixUniformName(),
            this._currentWorldMatrixBuffer
          );
          drawableBindGroup.setValue(
            ShaderHelper.getPrevWorldMatrixUniformName(),
            this._prevWorldMatrixBuffer
          );
          drawableBindGroup.setValue(
            ShaderHelper.getPrevWorldMatrixFrameUniformName(),
            this._framestampBuffer[0]
          );
          if ((this as unknown as Drawable).getBoneMatrices()) {
            drawableBindGroup.setValue(
              ShaderHelper.getBoneInvBindMatrixUniformName(),
              (this as unknown as Mesh).getSkinSpaceMatrix()
            );
          }
          drawableBindGroupTransfromTags.set(drawableBindGroup, currentTag);
        }
      }
    }
    applyTransformUniformsAll() {
      for (const ref of this._mdRenderQueueRef) {
        if (ref.valid && !ref.ref.disposed) {
          this.applyTransformUniforms(ref.ref);
        }
      }
    }
    applyMaterialUniformsAll() {
      for (const ref of this._mdRenderQueueRef) {
        if (ref.valid && !ref.ref.disposed) {
          const instanceInfo = ref.ref.getInstanceInfo(this as unknown as Drawable);
          if (instanceInfo) {
            this.applyMaterialUniforms(instanceInfo);
          }
        }
      }
    }
    applyMaterialUniforms(instanceInfo: DrawableInstanceInfo) {
      const uniforms = (this as unknown as BatchDrawable).getInstanceUniforms();
      if (uniforms) {
        instanceInfo.bindGroup.bindGroup.setRawData(
          ShaderHelper.getInstanceDataUniformName(),
          (instanceInfo.offset + ShaderHelper.MATERIAL_INSTANCE_DATA_OFFSET * 4) * 4,
          uniforms,
          0,
          uniforms.length
        );
      }
    }
    /**
     * Takes the current world matrix of the node at once, as the previous one too.
     *
     * @remarks
     * The world matrix a drawable renders with is refreshed in {@link Scene.frameUpdate}. A
     * drawable created and placed after that, e.g. in `updatePerCamera`, would be drawn that
     * frame with the matrix it had when created; call this once it is placed. The previous
     * matrix is set to the same, so it gets no motion from where it was created.
     */
    syncDrawableTransform() {
      const node = this.getNode();
      this._nodeTransformTag = node.transformTag;
      const frame = getDevice().frameInfo.frameCounter;
      this._currentWorldMatrixBuffer.set(node.worldMatrix);
      this._prevWorldMatrixBuffer.set(this._currentWorldMatrixBuffer);
      this._framestampBuffer[0] = frame;
      this._framestampBuffer[1] = frame;
      for (const ref of this._mdRenderQueueRef) {
        if (ref.valid && !ref.ref.disposed) {
          this.applyTransformUniforms(ref.ref);
        }
      }
    }
    updateState() {
      const currentTag = this.getNode().transformTag;
      if (this._nodeTransformTag !== currentTag) {
        this._nodeTransformTag = currentTag;
        const frame = getDevice().frameInfo.frameCounter;
        if (frame !== this._framestampBuffer[1]) {
          this._prevWorldMatrixBuffer.set(this._currentWorldMatrixBuffer);
          this._framestampBuffer[0] = frame;
          this._framestampBuffer[1] = frame;
        }
        this._currentWorldMatrixBuffer.set(this.getNode().worldMatrix);
        for (const ref of this._mdRenderQueueRef) {
          if (ref.valid && !ref.ref.disposed) {
            this.applyTransformUniforms(ref.ref);
          }
        }
      }
    }
    /** @internal */
    bind(ctx: DrawContext, renderQueue: Nullable<RenderQueue>) {
      const device = ctx.device;
      const drawableBindGroup = this.getDrawableBindGroup(device, !!ctx.instanceData, renderQueue!);
      device.setBindGroup(1, drawableBindGroup);
      if (ctx.instanceData) {
        device.setBindGroup(3, ctx.instanceData.culled?.bindGroup ?? ctx.instanceData.bindGroup.bindGroup);
      }
      if (ctx.materialFlags & MaterialVaryingFlags.SKIN_ANIMATION) {
        const boneTexture = (this as unknown as Mesh).getBoneMatrices()!;
        const skinData = (this as unknown as Mesh).getSkinInfluenceData();
        drawableBindGroup.setTexture(ShaderHelper.getBoneMatricesUniformName(), boneTexture);
        drawableBindGroup.setValue(
          ShaderHelper.getBoneInvBindMatrixUniformName(),
          (this as unknown as Mesh).getSkinSpaceMatrix()
        );
        boneTextureSize.setXY(boneTexture.width, boneTexture.height);
        drawableBindGroup.setValue(ShaderHelper.getBoneTextureSizeUniformName(), boneTextureSize);
        if (!ctx.instanceData) {
          drawableBindGroup.setValue(
            ShaderHelper.getSkinPaletteBaseUniformName(),
            (this as unknown as Mesh).getSkinPaletteBase()
          );
        }
        drawableBindGroup.setTexture(
          ShaderHelper.getSkinInfluenceDataUniformName(),
          skinData?.texture?.get() ?? getDefaultSkinInfluenceTexture()
        );
        skinInfluenceInfo.setXYZW(
          skinData?.width ?? 1,
          skinData?.height ?? 1,
          skinData?.influenceCount ?? 4,
          skinData ? Math.ceil(Math.max(0, skinData.influenceCount - 4) / 2) : 0
        );
        drawableBindGroup.setValue(ShaderHelper.getSkinInfluenceInfoUniformName(), skinInfluenceInfo);
      }
      if (ctx.materialFlags & MaterialVaryingFlags.MORPH_ANIMATION) {
        const morphData = (this as unknown as Mesh).getMorphData()!;
        const morphInfo = (this as unknown as Mesh).getRenderMorphInfo()!;
        drawableBindGroup.setTexture(ShaderHelper.getMorphDataUniformName(), morphData.texture!.get()!);
        drawableBindGroup.setBuffer(ShaderHelper.getMorphInfoUniformName(), morphInfo.buffer!.get()!);
      }
    }
    /** @internal */
    getDrawableBindGroup(device: AbstractDevice, instancing: boolean, renderQueue: RenderQueue) {
      const skinning = !!(this as unknown as Drawable).getBoneMatrices();
      const morphing = !!(this as unknown as Drawable).getMorphData();
      let bindGroup = instancing
        ? this._mdDrawableBindGroupInstanced.get(renderQueue)
        : skinning && morphing
          ? this._mdDrawableBindGroupSkinMorph
          : skinning
            ? this._mdDrawableBindGroupSkin
            : morphing
              ? this._mdDrawableBindGroupMorph
              : this._mdDrawableBindGroup;
      if (!bindGroup) {
        bindGroup = fetchBindGroup(skinning, morphing, instancing);
        if (instancing) {
          this._mdDrawableBindGroupInstanced.set(renderQueue, bindGroup);
        } else if (skinning && morphing) {
          this._mdDrawableBindGroupSkinMorph = bindGroup;
        } else if (skinning) {
          this._mdDrawableBindGroupSkin = bindGroup;
        } else if (morphing) {
          this._mdDrawableBindGroupMorph = bindGroup;
        } else {
          this._mdDrawableBindGroup = bindGroup;
        }
        if (!instancing) {
          bindGroup.setValue(ShaderHelper.getObjectColorUniformName(), this.getObjectColor());
        }
      }
      return bindGroup;
    }
    onDispose() {
      super.onDispose();
      this.renderQueueRefPrune(true);
      releaseBindGroup(this._mdDrawableBindGroup);
      releaseBindGroup(this._mdDrawableBindGroupSkin);
      releaseBindGroup(this._mdDrawableBindGroupMorph);
    }
  };
  return cls as unknown as T & { new (...args: any[]): IMixinDrawable };
}
