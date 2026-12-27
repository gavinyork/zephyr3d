import type { Nullable } from '@zephyr3d/base';
import { BoxSide } from '@zephyr3d/base';
import type { AbstractDevice, BindGroup, FrameBuffer, GPUProgram, Texture2D } from '@zephyr3d/device';
import type { Camera } from '../../camera/camera';
import type { DrawContext } from '../drawable';
import { RenderGraphExecutor } from '../rendergraph/executor';
import { buildTexelProgram, drawTexelPass, texelPassesUseCompute } from '../texel_pass';
import type { LocalFogVolumeViewData } from './lfv_shaders';
import {
  declareLocalFogVolumeUniforms,
  LOCAL_FOG_VOLUME_INSTANCE_VEC4S,
  setLocalFogVolumeUniforms,
  UNIFORM_NAME_LFV_INSTANCES,
  UNIFORM_NAME_LFV_PARAMS
} from './lfv_shaders';

/** Pixels across a tile of the screen the local fog volumes are culled for. @internal */
export const LOCAL_FOG_VOLUME_TILE_SIZE = 128;
/** Tiles across a workgroup of the culling on the compute path */
const TILE_GROUP = 8;

interface TileState {
  /** A 32-bit mask per tile, bit i set for the volume i of the view that may cover the tile */
  tiles: Texture2D;
  /** The render target of the culling on the fragment path */
  framebuffer: Nullable<FrameBuffer>;
  lastFrame: number;
}

/**
 * Finds, for each tile of the screen, which of the local fog volumes of the view may cover it, so
 * that the pass drawing them over the scene goes through only those, see
 * {@link LocalFogVolumeTiles.render}.
 * @internal
 */
export class LocalFogVolumeTiles {
  private static readonly _states = new Map<Camera, TileState>();
  private static _program: Nullable<GPUProgram> = null;
  private static _bindGroup: Nullable<BindGroup> = null;
  /** vec4[4]: rows 0, 1 and 3 of the view projection matrix, the near plane */
  private static readonly _planes = new Float32Array(16);
  /** (tiles across, tiles up, the width of a tile in NDC, its height in NDC) */
  private static readonly _grid = new Float32Array(4);
  /**
   * Culls the volumes of `data` for each tile of the view of `ctx`, setting its tiles and
   * tileParams.
   *
   * A volume is kept for a tile unless its bounding sphere lies wholly outside one of the planes
   * of the tile's part of the view frustum: its left, right, bottom and top sides and the near
   * plane. The side planes are those of the view projection matrix at the edges of the tile in
   * NDC (Gribb and Hartmann, "Fast Extraction of Viewing Frustum Planes from the
   * World-View-Projection Matrix").
   */
  static render(ctx: DrawContext, data: LocalFogVolumeViewData) {
    const device = ctx.device;
    const camera = ctx.camera;
    const frame = device.frameInfo.frameCounter;
    this.releaseStale(frame);
    const tilesX = Math.max(1, Math.ceil(ctx.renderWidth / LOCAL_FOG_VOLUME_TILE_SIZE));
    const tilesY = Math.max(1, Math.ceil(ctx.renderHeight / LOCAL_FOG_VOLUME_TILE_SIZE));
    const state = this.getState(device, camera, tilesX, tilesY);
    state.lastFrame = frame;
    // The unjittered matrix the passes reading the tiles reconstruct the view rays with
    const m = camera.viewProjectionMatrix;
    const planes = this._planes;
    planes[0] = m.m00;
    planes[1] = m.m01;
    planes[2] = m.m02;
    planes[3] = m.m03;
    planes[4] = m.m10;
    planes[5] = m.m11;
    planes[6] = m.m12;
    planes[7] = m.m13;
    planes[8] = m.m30;
    planes[9] = m.m31;
    planes[10] = m.m32;
    planes[11] = m.m33;
    const near = camera.frustum.planes[BoxSide.FRONT];
    planes[12] = near[0];
    planes[13] = near[1];
    planes[14] = near[2];
    planes[15] = near[3];
    const grid = this._grid;
    grid[0] = tilesX;
    grid[1] = tilesY;
    grid[2] = (2 * LOCAL_FOG_VOLUME_TILE_SIZE) / ctx.renderWidth;
    grid[3] = (2 * LOCAL_FOG_VOLUME_TILE_SIZE) / ctx.renderHeight;
    const program = (this._program ??= this.createProgram());
    const bindGroup = (this._bindGroup ??= device.createBindGroup(program.bindGroupLayouts[0]));
    setLocalFogVolumeUniforms(bindGroup, data, false);
    bindGroup.setValue('tilePlanes', planes);
    bindGroup.setValue('tileGrid', grid);
    RenderGraphExecutor.profileScope('LocalFogVolumeTiles', () => {
      device.pushDeviceStates();
      try {
        if (texelPassesUseCompute()) {
          bindGroup.setTexture('dst', state.tiles);
          device.setProgram(program);
          device.setBindGroup(0, bindGroup);
          device.compute(Math.ceil(tilesX / TILE_GROUP), Math.ceil(tilesY / TILE_GROUP), 1);
        } else {
          drawTexelPass(program, bindGroup, state.framebuffer!);
        }
      } finally {
        device.popDeviceStates();
      }
    });
    data.tiles = state.tiles;
    // A fragment's tile from its uv, which runs up the screen as the tiles do
    data.tileParams[0] = ctx.renderWidth / LOCAL_FOG_VOLUME_TILE_SIZE;
    data.tileParams[1] = ctx.renderHeight / LOCAL_FOG_VOLUME_TILE_SIZE;
    data.tileParams[2] = tilesX;
    data.tileParams[3] = tilesY;
  }
  /** Releases what every view keeps. */
  static releaseAll() {
    for (const state of this._states.values()) {
      this.disposeState(state);
    }
    this._states.clear();
  }
  private static getState(device: AbstractDevice, camera: Camera, tilesX: number, tilesY: number) {
    let state = this._states.get(camera);
    if (state && state.tiles.width === tilesX && state.tiles.height === tilesY && !state.tiles.disposed) {
      return state;
    }
    if (state) {
      this.disposeState(state);
    }
    const compute = texelPassesUseCompute();
    const tiles = device.createTexture2D('r32ui', tilesX, tilesY, {
      writable: compute,
      mipmapping: false
    })!;
    tiles.name = 'LocalFogVolumeTiles';
    let framebuffer: Nullable<FrameBuffer> = null;
    if (!compute) {
      framebuffer = device.createFrameBuffer([tiles], null);
      framebuffer.setColorAttachmentGenerateMipmaps(0, false);
    }
    state = { tiles, framebuffer, lastFrame: 0 };
    this._states.set(camera, state);
    return state;
  }
  /** Releases the views that are gone or have not drawn local fog volumes for a while. */
  private static releaseStale(frame: number) {
    for (const [camera, state] of this._states) {
      if (camera.disposed || frame - state.lastFrame > 120) {
        this.disposeState(state);
        this._states.delete(camera);
      }
    }
  }
  private static disposeState(state: TileState) {
    state.framebuffer?.dispose();
    state.tiles.dispose();
  }
  private static createProgram() {
    return buildTexelProgram({
      label: 'LocalFogVolumeTiles',
      workgroupSize: [TILE_GROUP, TILE_GROUP, 1],
      storage: (pb) => pb.texStorage2D.r32uint().storage(0),
      uintOutput: true,
      declare(pb) {
        declareLocalFogVolumeUniforms(this, false);
        this.tilePlanes = pb.vec4[4]().uniform(0);
        this.tileGrid = pb.vec4().uniform(0);
      },
      main(pb, id, emit) {
        this.$if(
          pb.and(pb.lessThan(id.x, pb.uint(this.tileGrid.x)), pb.lessThan(id.y, pb.uint(this.tileGrid.y))),
          function () {
            // The tile's edges in NDC, its last row and column cut off at the edge of the screen
            this.$l.ndcMin = pb.sub(pb.mul(pb.vec2(id.xy), this.tileGrid.zw), pb.vec2(1));
            this.$l.ndcMax = pb.min(
              pb.sub(pb.mul(pb.add(pb.vec2(id.xy), pb.vec2(1)), this.tileGrid.zw), pb.vec2(1)),
              pb.vec2(1)
            );
            this.$l.row0 = this.tilePlanes.at(0);
            this.$l.row1 = this.tilePlanes.at(1);
            this.$l.row3 = this.tilePlanes.at(2);
            // Facing into the tile: x >= w * left, x <= w * right, likewise for y
            this.$l.p0 = pb.sub(this.row0, pb.mul(this.row3, this.ndcMin.x));
            this.$l.p1 = pb.sub(pb.mul(this.row3, this.ndcMax.x), this.row0);
            this.$l.p2 = pb.sub(this.row1, pb.mul(this.row3, this.ndcMin.y));
            this.$l.p3 = pb.sub(pb.mul(this.row3, this.ndcMax.y), this.row1);
            this.p0 = pb.div(this.p0, pb.length(this.p0.xyz));
            this.p1 = pb.div(this.p1, pb.length(this.p1.xyz));
            this.p2 = pb.div(this.p2, pb.length(this.p2.xyz));
            this.p3 = pb.div(this.p3, pb.length(this.p3.xyz));
            this.$l.p4 = this.tilePlanes.at(3);
            this.$l.mask = pb.uint(0);
            this.$for(pb.int('i'), 0, pb.int(this[UNIFORM_NAME_LFV_PARAMS].at(0).x), function () {
              this.$l.sphere = this[UNIFORM_NAME_LFV_INSTANCES].at(
                pb.mul(this.i, LOCAL_FOG_VOLUME_INSTANCE_VEC4S)
              );
              this.$l.center = pb.vec4(this.sphere.xyz, 1);
              this.$l.nearest = pb.min(
                pb.min(pb.dot(this.p0, this.center), pb.dot(this.p1, this.center)),
                pb.min(
                  pb.min(pb.dot(this.p2, this.center), pb.dot(this.p3, this.center)),
                  pb.dot(this.p4, this.center)
                )
              );
              this.$if(pb.greaterThanEqual(this.nearest, pb.neg(this.sphere.w)), function () {
                this.mask = pb.compOr(this.mask, pb.sal(pb.uint(1), pb.uint(this.i)));
              });
            });
            emit(this, pb.uvec2(id.xy), pb.uvec4(this.mask, pb.uint(0), pb.uint(0), pb.uint(0)));
          }
        );
      }
    });
  }
}
