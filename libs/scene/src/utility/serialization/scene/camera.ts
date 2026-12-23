import { Interpolator } from '@zephyr3d/base';
import { defineProps, type SerializableClass } from '../types';
import { Camera, OrthoCamera, PerspectiveCamera } from '../../../camera';
import type {
  CameraOITMode,
  SSGIQualityPreset,
  SSRTraceMethod,
  SSSDebugView,
  SSSQualityPreset
} from '../../../camera';
import type { SSSDebugOutput } from '../../../posteffect/postsss';
import type { GTAOQuality } from '../../../render/gtao';
import { Tonemap } from '../../../posteffect/tonemap';
import type { AutoExposureMode } from '../../../posteffect/tonemap';
import type { ToneMapOperator } from '../../../posteffect/tonemap_lut';
import type { LocalExposureResolution } from '../../../posteffect/local_exposure';
import { SceneNode } from '../../../scene';
import type { CameraExposureMode, CameraProjectionMode, CameraSensorFit } from '../../physical';
import {
  TAA_DEBUG_ALAPH,
  TAA_DEBUG_CURRENT_COLOR,
  TAA_DEBUG_EDGE,
  TAA_DEBUG_HISTORY_COLOR,
  TAA_DEBUG_MOTION_VECTOR,
  TAA_DEBUG_NONE,
  TAA_DEBUG_STRENGTH,
  TAA_DEBUG_VELOCITY
} from '../../../shaders';

/** @internal */
export function getCameraClass(): SerializableClass {
  return {
    ctor: Camera,
    name: 'Camera',
    parent: SceneNode,
    createFunc(ctx: SceneNode) {
      const node = new Camera(ctx.scene);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'UseScreenSettings',
          type: 'bool',
          default: false,
          get(this: Camera, value) {
            value.bool[0] = this.adapted;
          },
          set(this: Camera, value) {
            this.adapted = value.bool[0];
          }
        },
        {
          name: 'DesignWidth',
          type: 'int',
          options: { minValue: 1 },
          default: 1280,
          isHidden(this: Camera) {
            return !this.adapted;
          },
          get(this: Camera, value) {
            value.num[0] = this.screenConfig.designWidth;
          },
          set(this: Camera, value) {
            this.screenConfig = { ...this.screenConfig, designWidth: value.num[0] };
          }
        },
        {
          name: 'DesignHeight',
          type: 'int',
          options: { minValue: 1 },
          default: 720,
          isHidden(this: Camera) {
            return !this.adapted;
          },
          get(this: Camera, value) {
            value.num[0] = this.screenConfig.designHeight;
          },
          set(this: Camera, value) {
            this.screenConfig = { ...this.screenConfig, designHeight: value.num[0] };
          }
        },
        {
          name: 'ScreenScaleMode',
          type: 'string',
          default: 'cover',
          options: {
            enum: {
              labels: ['ShowAll', 'NoBorder', 'ExactFit', 'FixedWidth', 'FixedHeight'],
              values: ['fit', 'cover', 'stretch', 'fit-width', 'fit-height']
            }
          },
          isHidden(this: Camera) {
            return !this.adapted;
          },
          get(this: Camera, value) {
            value.str[0] = this.screenConfig.scaleMode;
          },
          set(this: Camera, value) {
            this.screenConfig = { ...this.screenConfig, scaleMode: value.str[0] as any };
          }
        },
        {
          name: 'HDR',
          type: 'bool',
          default: false,
          get(this: Camera, value) {
            value.bool[0] = this.HDR;
          },
          set(this: Camera, value) {
            this.HDR = value.bool[0];
          }
        },
        {
          name: 'HiZ',
          type: 'bool',
          default: false,
          get(this: Camera, value) {
            value.bool[0] = this.HiZ;
          },
          set(this: Camera, value) {
            this.HiZ = value.bool[0];
          }
        },
        {
          name: 'LodDistanceScale',
          description:
            'Above 1 meshes with levels of detail switch to their simpler levels closer to the camera, below 1 they keep the detailed levels farther away',
          type: 'float',
          options: { minValue: 0, maxValue: 8 },
          default: 1,
          get(this: Camera, value) {
            value.num[0] = this.lodDistanceScale;
          },
          set(this: Camera, value) {
            this.lodDistanceScale = value.num[0];
          }
        },
        {
          name: 'ResolutionScale',
          description:
            'Renders the scene at this fraction of the output resolution in each dimension; TAA reconstructs the full resolution over a few frames, without TAA the image is scaled up bilinearly',
          type: 'float',
          options: { minValue: 0.25, maxValue: 1 },
          default: 1,
          get(this: Camera, value) {
            value.num[0] = this.resolutionScale;
          },
          set(this: Camera, value) {
            this.resolutionScale = value.num[0];
          }
        },
        {
          name: 'ScreenSpaceShadow',
          type: 'bool',
          default: true,
          get(this: Camera, value) {
            value.bool[0] = this.screenSpaceShadowMask;
          },
          set(this: Camera, value) {
            this.screenSpaceShadowMask = value.bool[0];
          }
        },
        {
          name: 'ContactShadows',
          description:
            'Adds sharp shadows where objects touch, for lights with a contact shadow length. Needs ScreenSpaceShadow',
          type: 'bool',
          default: true,
          get(this: Camera, value) {
            value.bool[0] = this.contactShadows;
          },
          set(this: Camera, value) {
            this.contactShadows = value.bool[0];
          }
        },
        {
          name: 'OITMode',
          type: 'string',
          default: 'none',
          options: {
            label: 'OIT',
            group: 'Rendering',
            enum: {
              labels: ['None', 'Weighted', 'ABuffer', 'DualDepthPeeling'],
              values: ['none', 'weighted', 'abuffer', 'dual-depth']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.oitMode;
          },
          set(this: Camera, value) {
            this.oitMode = value.str[0] as CameraOITMode;
          }
        },
        {
          name: 'ABufferLayers',
          type: 'int',
          default: 20,
          options: {
            label: 'ABuffer Layers',
            group: 'Rendering',
            minValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.oitABufferLayers;
          },
          set(this: Camera, value) {
            this.oitABufferLayers = value.num[0];
          },
          isValid(this: Camera) {
            return this.oitMode === 'abuffer';
          }
        },
        {
          name: 'DualDepthPeels',
          type: 'int',
          default: 8,
          options: {
            label: 'Depth Peels',
            group: 'Rendering',
            minValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.oitDualDepthPeels;
          },
          set(this: Camera, value) {
            this.oitDualDepthPeels = value.num[0];
          },
          isValid(this: Camera) {
            return this.oitMode === 'dual-depth';
          }
        },
        {
          name: 'SSSDebugOutput',
          type: 'string',
          phase: 0,
          default: 'none',
          options: {
            label: 'SSSDebugOutput',
            group: 'PostProcessing',
            enum: {
              labels: [
                'None',
                'Diffusible',
                'Diffuse Amount',
                'Profile Id',
                'Normal',
                'Diffusion Distance',
                'Sample Radius',
                'Weight',
                'Acceptance',
                'Center Weight',
                'Diffused',
                'Thickness'
              ],
              values: [
                'none',
                'diffusible',
                'diffuseAmount',
                'profileId',
                'normal',
                'diffusionDistance',
                'sampleRadius',
                'weight',
                'acceptance',
                'centerWeight',
                'diffused',
                'thickness'
              ]
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.SSSDebugOutput;
          },
          set(this: Camera, value) {
            this.SSSDebugOutput = value.str[0] as SSSDebugOutput;
          }
        },
        {
          name: 'ToneMapEnabled',
          type: 'bool',
          phase: 0,
          default: true,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/ToneMap'
          },
          get(this: Camera, value) {
            value.bool[0] = this.toneMap;
          },
          set(this: Camera, value) {
            this.toneMap = value.bool[0];
          }
        },
        {
          name: 'ToneMapExposure',
          type: 'float',
          options: { minValue: 0, maxValue: 8, label: 'Exposure', group: 'PostProcessing/ToneMap' },
          phase: 0,
          default: 1,
          get(this: Camera, value) {
            value.num[0] = this.toneMapExposure;
          },
          set(this: Camera, value) {
            this.toneMapExposure = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode === 'physical';
          }
        },
        {
          name: 'ToneMapOperator',
          description:
            'Curve that maps the scene to the screen. ACES is contrasty and shifts bright colours towards yellow; AgX is gentler and lets overexposed colours fade to white in their own hue; PBR Neutral keeps base colours as authored up to about 80% brightness, for product and material views',
          type: 'string',
          phase: 0,
          default: 'aces',
          options: {
            label: 'Operator',
            group: 'PostProcessing/ToneMap',
            enum: {
              labels: ['ACES', 'AgX', 'PBR Neutral'],
              values: ['aces', 'agx', 'neutral']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.toneMapOperator;
          },
          set(this: Camera, value) {
            this.toneMapOperator = value.str[0] as ToneMapOperator;
          }
        },
        {
          name: 'WhiteBalanceTemperature',
          description:
            'Colour temperature in kelvin of the light that is to look white, like the white balance of a camera: set 3200 to make a room lit by warm lamps look neutral. Lower values cool the image, higher ones warm it; 6500 leaves it as it is',
          type: 'float',
          phase: 0,
          default: 6500,
          options: {
            label: 'White Balance',
            group: 'PostProcessing/ToneMap',
            minValue: 1000,
            maxValue: 15000,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.whiteBalanceTemperature;
          },
          set(this: Camera, value) {
            this.whiteBalanceTemperature = value.num[0];
          }
        },
        {
          name: 'WhiteBalanceTint',
          description:
            'Green to magenta shift of the white balance: positive values add magenta, to correct greenish light such as fluorescent tubes; negative values add green',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Tint',
            group: 'PostProcessing/ToneMap',
            minValue: -1,
            maxValue: 1,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.whiteBalanceTint;
          },
          set(this: Camera, value) {
            this.whiteBalanceTint = value.num[0];
          }
        },
        {
          name: 'ExposureMode',
          description:
            'Where the exposure comes from: EV100 sets it as one number (15 a sunny day, 12 overcast, 7 a lit room, -4 a moonlit night; one more is one stop darker); Physical Camera computes it from the aperture, shutter time and ISO, which change nothing else. The compensation is taken off either way',
          type: 'string',
          phase: 1,
          default: 'physicalCamera',
          options: {
            label: 'Exposure Mode',
            group: 'PostProcessing/ToneMap',
            enum: {
              labels: ['Physical Camera', 'EV100'],
              values: ['physicalCamera', 'ev100']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.exposureMode;
          },
          set(this: Camera, value) {
            this.exposureMode = value.str[0] as CameraExposureMode;
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'ExposureEV100',
          description:
            'Exposure value at ISO 100 the view is exposed for: 15 a sunny day, 12 overcast, 7 a lit room, -4 a moonlit night. One more is one stop (half the light) darker',
          type: 'float',
          phase: 1,
          default: 15,
          options: {
            label: 'EV100',
            group: 'PostProcessing/ToneMap',
            minValue: -10,
            maxValue: 24,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.exposureEV100;
          },
          set(this: Camera, value) {
            this.exposureEV100 = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical' || this.exposureMode !== 'ev100';
          }
        },
        {
          name: 'Aperture',
          type: 'float',
          phase: 1,
          default: 16,
          options: {
            label: 'Aperture (f-number)',
            group: 'PostProcessing/ToneMap',
            minValue: 0.1,
            maxValue: 64,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.aperture;
          },
          set(this: Camera, value) {
            this.aperture = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical' || this.exposureMode === 'ev100';
          }
        },
        {
          name: 'ShutterSpeed',
          description: 'Shutter-open time in seconds',
          type: 'float',
          phase: 1,
          default: 1 / 125,
          options: {
            label: 'Shutter (seconds)',
            group: 'PostProcessing/ToneMap',
            minValue: 0.000001,
            maxValue: 60,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.shutterSpeed;
          },
          set(this: Camera, value) {
            this.shutterSpeed = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical' || this.exposureMode === 'ev100';
          }
        },
        {
          name: 'ISO',
          type: 'float',
          phase: 1,
          default: 100,
          options: {
            group: 'PostProcessing/ToneMap',
            minValue: 1,
            maxValue: 204800,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.ISO;
          },
          set(this: Camera, value) {
            this.ISO = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical' || this.exposureMode === 'ev100';
          }
        },
        {
          name: 'ExposureCompensation',
          description: 'Exposure compensation in stops',
          type: 'float',
          phase: 1,
          default: 0,
          options: {
            label: 'Compensation (EV)',
            group: 'PostProcessing/ToneMap',
            minValue: -10,
            maxValue: 10,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.exposureCompensation;
          },
          set(this: Camera, value) {
            this.exposureCompensation = value.num[0];
          },
          isHidden(this: Camera) {
            return this.scene?.lightingMode !== 'physical';
          }
        },
        {
          name: 'AutoExposure',
          description:
            "Adapts the exposure to the brightness of the view, like an eye or a camera: walking from daylight into a dark room, the image darkens at first and then brightens as the exposure catches up. The camera's own exposure settings then only set where the adaptation starts",
          type: 'bool',
          phase: 0,
          default: false,
          options: { label: 'Auto Exposure', group: 'PostProcessing/ToneMap' },
          get(this: Camera, value) {
            value.bool[0] = this.autoExposure;
          },
          set(this: Camera, value) {
            this.autoExposure = value.bool[0];
          }
        },
        {
          name: 'AutoExposureMode',
          description:
            'Perceptual keeps dark views darker than bright ones, as eyes see them, and a sunny day looks brighter than an office. Curve brings every view to the same middle grey. Either way the exposure curve then brightens or darkens the view for how bright it is',
          type: 'string',
          phase: 0,
          default: 'perceptual',
          options: {
            label: 'Mode',
            group: 'PostProcessing/ToneMap',
            enum: {
              labels: ['Perceptual', 'Curve'],
              values: ['perceptual', 'curve']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.autoExposureMode;
          },
          set(this: Camera, value) {
            this.autoExposureMode = value.str[0] as AutoExposureMode;
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureMinEV100',
          description:
            'Darkest view the exposure still adapts to, as the EV100 of its average brightness (-4 is a moonlit night, 3 a dim room). Anything darker is not brightened further and looks darker; raise it to keep nights and caves dark',
          type: 'float',
          phase: 0,
          default: -10,
          options: { label: 'Min EV100', group: 'PostProcessing/ToneMap', minValue: -16, maxValue: 24 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureMinEV100;
          },
          set(this: Camera, value) {
            this.autoExposureMinEV100 = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureMaxEV100',
          description:
            'Brightest view the exposure still adapts to, as the EV100 of its average brightness (15 is a sunny day). Anything brighter is not darkened further and looks brighter; lower it to let snow and glare burn out',
          type: 'float',
          phase: 0,
          default: 20,
          options: { label: 'Max EV100', group: 'PostProcessing/ToneMap', minValue: -16, maxValue: 24 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureMaxEV100;
          },
          set(this: Camera, value) {
            this.autoExposureMaxEV100 = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureBias',
          description:
            'Stops added to the exposure auto exposure settles on: positive brightens the adapted view, negative darkens it',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Bias (EV)',
            group: 'PostProcessing/ToneMap',
            minValue: -8,
            maxValue: 8,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureBias;
          },
          set(this: Camera, value) {
            this.autoExposureBias = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureLowPercent',
          description:
            'The view is metered as a histogram of its brightness; this share of it, the darkest, is left out of the average the exposure adapts to, so that dark corners and shadows do not brighten the view',
          type: 'float',
          phase: 0,
          default: 10,
          options: { label: 'Low Percent', group: 'PostProcessing/ToneMap', minValue: 0, maxValue: 100 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureLowPercent;
          },
          set(this: Camera, value) {
            this.autoExposureLowPercent = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureHighPercent',
          description:
            'The view is metered as a histogram of its brightness; what lies above this percentile, the brightest, is left out of the average the exposure adapts to, so that lights, the sun and patches of sky do not darken the view',
          type: 'float',
          phase: 0,
          default: 90,
          options: { label: 'High Percent', group: 'PostProcessing/ToneMap', minValue: 0, maxValue: 100 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureHighPercent;
          },
          set(this: Camera, value) {
            this.autoExposureHighPercent = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureCurve',
          description:
            'How much brighter (positive stops) or darker (negative) a view comes out for how bright it is: the horizontal axis is the EV100 of the view, from -10 (a starlit night) to 20 (bright sun). The default leaves daylight and bright rooms (8 and up) as they are and darkens dimmer views more and more, 2 stops at deep dusk (-5) and 5 at a starlit night, so nights look like nights. Pull points down to darken, up to see more',
          type: 'object',
          phase: 0,
          default: null,
          options: {
            label: 'Curve',
            group: 'PostProcessing/ToneMap',
            objectTypes: [Interpolator],
            edit: 'curve1f'
          },
          create() {
            return Tonemap.createDefaultAutoExposureCurve();
          },
          isNullable() {
            return true;
          },
          get(this: Camera, value) {
            value.object[0] = this.autoExposureCurve;
          },
          set(this: Camera, value) {
            const curve = value.object[0];
            this.autoExposureCurve = curve instanceof Interpolator ? curve : null;
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureSpeedUp',
          description:
            'How fast auto exposure adapts when the view gets brighter; at 3 it covers 95% of the change in a second',
          type: 'float',
          phase: 0,
          default: 3,
          options: { label: 'Speed To Bright', group: 'PostProcessing/ToneMap', minValue: 0, maxValue: 20 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureSpeedUp;
          },
          set(this: Camera, value) {
            this.autoExposureSpeedUp = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'AutoExposureSpeedDown',
          description:
            'How fast auto exposure adapts when the view gets darker; at 1 it covers 63% of the change in a second',
          type: 'float',
          phase: 0,
          default: 1,
          options: { label: 'Speed To Dark', group: 'PostProcessing/ToneMap', minValue: 0, maxValue: 20 },
          get(this: Camera, value) {
            value.num[0] = this.autoExposureSpeedDown;
          },
          set(this: Camera, value) {
            this.autoExposureSpeedDown = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.autoExposure;
          }
        },
        {
          name: 'LocalExposureResolution',
          description:
            'Resolution local exposure reads the view at: Quarter costs about a quarter as much, Half follows the outlines of bright and dark regions more closely',
          type: 'string',
          phase: 0,
          default: 'quarter',
          options: {
            label: 'Resolution',
            group: 'PostProcessing/LocalExposure',
            enum: {
              labels: ['Half', 'Quarter'],
              values: ['half', 'quarter']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.localExposureResolution;
          },
          set(this: Camera, value) {
            this.localExposureResolution = value.str[0] as LocalExposureResolution;
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureHighlightContrast',
          description:
            'How much of the brightness of large bright regions, a sky or a sunlit wall seen from the shade, is kept: 1 keeps all of it (local exposure off), lower values bring them down towards the rest of the view so they no longer blow out, while the detail within them stays',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Highlight Contrast',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureHighlightContrast;
          },
          set(this: Camera, value) {
            this.localExposureHighlightContrast = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureShadowContrast',
          description:
            'How much of the darkness of large dark regions is kept: 1 keeps all of it, lower values lift shaded areas towards the rest of the view and reveal what is in them. Keep it at 1 to keep nights and caves dark',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Shadow Contrast',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureShadowContrast;
          },
          set(this: Camera, value) {
            this.localExposureShadowContrast = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureDetailStrength',
          description:
            'Contrast of the fine detail within each region: above 1 makes textures and edges crisper, below 1 softer',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Detail Strength',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureDetailStrength;
          },
          set(this: Camera, value) {
            this.localExposureDetailStrength = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureBlurredLuminanceBlend',
          description:
            'How bright and dark regions are told apart: higher values give softer, wider transitions between them but can leave halos along their edges, lower values follow the edges closely',
          type: 'float',
          phase: 0,
          default: 0.6,
          options: {
            label: 'Blurred Blend',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureBlurredLuminanceBlend;
          },
          set(this: Camera, value) {
            this.localExposureBlurredLuminanceBlend = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureBlurredLuminanceKernelSizePercent',
          description:
            'Size of the soft regions, in percent of the width of the view: larger values even out bigger areas',
          type: 'float',
          phase: 0,
          default: 50,
          options: {
            label: 'Blur Size %',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 100
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureBlurredLuminanceKernelSizePercent;
          },
          set(this: Camera, value) {
            this.localExposureBlurredLuminanceKernelSizePercent = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureMiddleGreyBias',
          description:
            'Shifts, in stops, the brightness that bright and dark regions are pulled towards: positive values brighten the result, negative darken it',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Middle Grey Bias',
            group: 'PostProcessing/LocalExposure',
            minValue: -15,
            maxValue: 15
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureMiddleGreyBias;
          },
          set(this: Camera, value) {
            this.localExposureMiddleGreyBias = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureHighlightThreshold',
          description:
            'Stops of brightness above the middle of the view that are left as they are before highlights start being brought down',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Highlight Threshold',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureHighlightThreshold;
          },
          set(this: Camera, value) {
            this.localExposureHighlightThreshold = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureShadowThreshold',
          description:
            'Stops of darkness below the middle of the view that are left as they are before shadows start being lifted',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Shadow Threshold',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureShadowThreshold;
          },
          set(this: Camera, value) {
            this.localExposureShadowThreshold = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureHighlightThresholdStrength',
          description:
            'How suddenly highlights start being brought down past their threshold: 1 at once, lower values ease in over more stops',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Highlight Threshold Strength',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureHighlightThresholdStrength;
          },
          set(this: Camera, value) {
            this.localExposureHighlightThresholdStrength = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'LocalExposureShadowThresholdStrength',
          description:
            'How suddenly shadows start being lifted past their threshold: 1 at once, lower values ease in over more stops',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Shadow Threshold Strength',
            group: 'PostProcessing/LocalExposure',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.localExposureShadowThresholdStrength;
          },
          set(this: Camera, value) {
            this.localExposureShadowThresholdStrength = value.num[0];
          },
          isHidden(this: Camera) {
            return !this.toneMap;
          }
        },
        {
          name: 'ColorAdjustEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/ColorAdjust'
          },
          get(this: Camera, value) {
            value.bool[0] = this.colorAdjust;
          },
          set(this: Camera, value) {
            this.colorAdjust = value.bool[0];
          }
        },
        {
          name: 'ColorAdjustSaturation',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            label: 'Saturation',
            group: 'PostProcessing/ColorAdjust',
            minValue: 0,
            maxValue: 2,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.colorAdjustSaturation;
          },
          set(this: Camera, value) {
            this.colorAdjustSaturation = value.num[0];
          },
          isValid(this: Camera) {
            return this.colorAdjust;
          }
        },
        {
          name: 'ColorAdjustContrast',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            label: 'Contrast',
            group: 'PostProcessing/ColorAdjust',
            minValue: 0,
            maxValue: 2,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.colorAdjustContrast;
          },
          set(this: Camera, value) {
            this.colorAdjustContrast = value.num[0];
          },
          isValid(this: Camera) {
            return this.colorAdjust;
          }
        },
        {
          name: 'ColorAdjustHue',
          type: 'float',
          phase: 1,
          default: 0,
          options: {
            label: 'Hue',
            group: 'PostProcessing/ColorAdjust',
            minValue: -1,
            maxValue: 1,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.colorAdjustHue / 180;
          },
          set(this: Camera, value) {
            this.colorAdjustHue = value.num[0] * 180;
          },
          isValid(this: Camera) {
            return this.colorAdjust;
          }
        },
        {
          name: 'Sharpen',
          description:
            'Crisper detail and edges. With tone mapping on, edges against much brighter areas such as the sun or bright sky are left as they are.',
          type: 'float',
          phase: 1,
          default: 0,
          options: {
            label: 'Sharpen',
            group: 'PostProcessing/ColorAdjust',
            minValue: 0,
            maxValue: 2,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.colorAdjustSharpen;
          },
          set(this: Camera, value) {
            this.colorAdjustSharpen = value.num[0];
          },
          isValid(this: Camera) {
            return this.colorAdjust;
          }
        },
        {
          name: 'BloomEnabled',
          type: 'bool',
          phase: 0,
          default: true,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/Bloom'
          },
          get(this: Camera, value) {
            value.bool[0] = this.bloom;
          },
          set(this: Camera, value) {
            this.bloom = value.bool[0];
          }
        },
        {
          name: 'BloomMaxDownsampleLevels',
          type: 'int',
          options: { minValue: 0, maxValue: 8, label: 'MaxDownsampleLevels', group: 'PostProcessing/Bloom' },
          phase: 0,
          default: 4,
          get(this: Camera, value) {
            value.num[0] = this.bloomMaxDownsampleLevels;
          },
          set(this: Camera, value) {
            this.bloomMaxDownsampleLevels = value.num[0];
          }
        },
        {
          name: 'BloomDownsampleLimit',
          type: 'int',
          options: { minValue: 2, maxValue: 64, label: 'DownsampleLimit', group: 'PostProcessing/Bloom' },
          phase: 0,
          default: 32,
          get(this: Camera, value) {
            value.num[0] = this.bloomDownsampleLimit;
          },
          set(this: Camera, value) {
            this.bloomDownsampleLimit = value.num[0];
          }
        },
        {
          name: 'BloomThreshold',
          description:
            'Luminance above which a pixel blooms. Under physical lighting the buffer is camera ' +
            'pre-exposed, where 0.8 is roughly a white surface in direct sunlight; lower it for a ' +
            'more pronounced glow.',
          type: 'float',
          options: {
            animatable: true,
            minValue: 0,
            // Not capped at 1: physical scenes legitimately threshold above sunlit white to
            // restrict blooming to genuine emitters.
            maxValue: 8,
            label: 'Threshold',
            group: 'PostProcessing/Bloom'
          },
          phase: 0,
          default: 0.8,
          get(this: Camera, value) {
            value.num[0] = this.bloomThreshold;
          },
          set(this: Camera, value) {
            this.bloomThreshold = value.num[0];
          }
        },
        {
          name: 'BloomThresholdKnee',
          type: 'float',
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 1,
            label: 'ThresholdKnee',
            group: 'PostProcessing/Bloom'
          },
          phase: 0,
          default: 0,
          get(this: Camera, value) {
            value.num[0] = this.bloomThresholdKnee;
          },
          set(this: Camera, value) {
            this.bloomThresholdKnee = value.num[0];
          }
        },
        {
          name: 'BloomIntensity',
          type: 'float',
          options: {
            animatable: true,
            minValue: 0,
            maxValue: 8,
            label: 'Intensity',
            group: 'PostProcessing/Bloom'
          },
          phase: 0,
          default: 1,
          get(this: Camera, value) {
            value.num[0] = this.bloomIntensity;
          },
          set(this: Camera, value) {
            this.bloomIntensity = value.num[0];
          }
        },
        {
          name: 'FXAAEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/FXAA'
          },
          get(this: Camera, value) {
            value.bool[0] = this.FXAA;
          },
          set(this: Camera, value) {
            this.FXAA = value.bool[0];
          }
        },
        {
          name: 'TAAEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/TAA'
          },
          get(this: Camera, value) {
            value.bool[0] = this.TAA;
          },
          set(this: Camera, value) {
            this.TAA = value.bool[0];
          }
        },
        {
          name: 'TAADebug',
          type: 'int',
          phase: 1,
          options: {
            label: 'Debug',
            group: 'PostProcessing/TAA',
            enum: {
              labels: [
                'None',
                'Current Color',
                'History Color',
                'Velocity',
                'Edge',
                'Alpha',
                'Motion Vector',
                'Strength'
              ],
              values: [
                TAA_DEBUG_NONE,
                TAA_DEBUG_CURRENT_COLOR,
                TAA_DEBUG_HISTORY_COLOR,
                TAA_DEBUG_VELOCITY,
                TAA_DEBUG_EDGE,
                TAA_DEBUG_ALAPH,
                TAA_DEBUG_MOTION_VECTOR,
                TAA_DEBUG_STRENGTH
              ]
            }
          },
          default: TAA_DEBUG_NONE,
          get(this: Camera, value) {
            value.num[0] = this.TAADebug;
          },
          set(this: Camera, value) {
            this.TAADebug = value.num[0];
          },
          isValid() {
            return !!this.TAA;
          }
        },
        {
          name: 'TAAMipBias',
          description:
            'Mip bias added to material textures while TAA is on: negative values keep more texture detail, which the accumulation filters, at the cost of more shimmer',
          type: 'float',
          phase: 1,
          options: {
            label: 'Mip Bias',
            group: 'PostProcessing/TAA',
            minValue: -2,
            maxValue: 0
          },
          default: 0,
          get(this: Camera, value) {
            value.num[0] = this.TAAMipBias;
          },
          set(this: Camera, value) {
            this.TAAMipBias = value.num[0];
          },
          isValid() {
            return !!this.TAA;
          }
        },
        {
          name: 'MotionBlurEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/MotionBlur'
          },
          get(this: Camera, value) {
            value.bool[0] = this.motionBlur;
          },
          set(this: Camera, value) {
            this.motionBlur = value.bool[0];
          }
        },
        {
          name: 'MotionBlurStrength',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            label: 'Strength',
            group: 'PostProcessing/MotionBlur',
            animatable: true,
            minValue: 0,
            maxValue: 10
          },
          get(this: Camera, value) {
            value.num[0] = this.motionBlurStrength;
          },
          set(this: Camera, value) {
            this.motionBlurStrength = value.num[0];
          },
          isValid(this: Camera) {
            return this.motionBlur;
          }
        },
        {
          name: 'MotionBlurShutterBias',
          type: 'float',
          phase: 1,
          default: 0.5,
          options: {
            label: 'Shutter bias',
            group: 'PostProcessing/MotionBlur',
            animatable: true,
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.motionBlurShutterBias;
          },
          set(this: Camera, value) {
            this.motionBlurShutterBias = value.num[0];
          },
          isValid(this: Camera) {
            return this.motionBlur;
          }
        },
        {
          name: 'MotionBlurMaxLength',
          type: 'float',
          phase: 1,
          default: 40,
          options: {
            label: 'Max length (px)',
            group: 'PostProcessing/MotionBlur',
            animatable: true,
            minValue: 4,
            maxValue: 400
          },
          get(this: Camera, value) {
            value.num[0] = this.motionBlurMaxLength;
          },
          set(this: Camera, value) {
            this.motionBlurMaxLength = value.num[0];
          },
          isValid(this: Camera) {
            return this.motionBlur;
          }
        },
        {
          name: 'SSGIEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: { label: 'Enabled', group: 'PostProcessing/SSGI' },
          get(this: Camera, value) {
            value.bool[0] = this.SSGI;
          },
          set(this: Camera, value) {
            this.SSGI = value.bool[0];
          }
        },
        {
          name: 'SSGIQualityPreset',
          type: 'string',
          phase: 1,
          default: 'quality',
          options: {
            label: 'Quality',
            group: 'PostProcessing/SSGI',
            enum: {
              labels: ['Quality', 'Balanced', 'Performance', 'Custom'],
              values: ['quality', 'balanced', 'performance', 'custom']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.ssgiQualityPreset;
          },
          set(this: Camera, value) {
            this.ssgiQualityPreset = value.str[0] as SSGIQualityPreset;
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIHalfResolution',
          type: 'bool',
          phase: 2,
          default: false,
          options: {
            label: 'HalfResolution',
            group: 'PostProcessing/SSGI'
          },
          get(this: Camera, value) {
            value.bool[0] = this.ssgiHalfResolution;
          },
          set(this: Camera, value) {
            this.ssgiHalfResolution = value.bool[0];
          },
          isValid(this: Camera) {
            return this.SSGI && this.ssgiQualityPreset === 'custom';
          }
        },
        {
          name: 'SSGIRaysPerPixel',
          type: 'int',
          phase: 2,
          default: 2,
          options: {
            label: 'RaysPerPixel',
            group: 'PostProcessing/SSGI',
            minValue: 1,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiRaysPerPixel;
          },
          set(this: Camera, value) {
            this.ssgiRaysPerPixel = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI && this.ssgiQualityPreset === 'custom';
          }
        },
        {
          name: 'SSGIMaxSteps',
          type: 'int',
          phase: 2,
          default: 64,
          options: {
            label: 'MaxSteps',
            group: 'PostProcessing/SSGI',
            minValue: 1,
            maxValue: 256
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiMaxSteps;
          },
          set(this: Camera, value) {
            this.ssgiMaxSteps = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI && this.ssgiQualityPreset === 'custom';
          }
        },
        {
          name: 'SSGIDenoisePasses',
          type: 'int',
          phase: 2,
          default: 4,
          options: {
            label: 'DenoisePasses',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 5
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiDenoisePasses;
          },
          set(this: Camera, value) {
            this.ssgiDenoisePasses = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI && this.ssgiQualityPreset === 'custom';
          }
        },
        {
          name: 'SSGIIntensity',
          type: 'float',
          phase: 1,
          default: 0.7,
          options: {
            label: 'Intensity',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 4,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiIntensity;
          },
          set(this: Camera, value) {
            this.ssgiIntensity = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIAOIntensity',
          type: 'float',
          phase: 1,
          default: 0.8,
          options: {
            label: 'AO intensity',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 1,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiAOIntensity;
          },
          set(this: Camera, value) {
            this.ssgiAOIntensity = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIAOPower',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            label: 'AO contrast',
            group: 'PostProcessing/SSGI',
            minValue: 0.01,
            maxValue: 4,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiAOPower;
          },
          set(this: Camera, value) {
            this.ssgiAOPower = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGISkyOcclusion',
          type: 'float',
          phase: 1,
          default: 1,
          options: {
            label: 'Sky occlusion',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 1,
            animatable: true
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiSkyOcclusion;
          },
          set(this: Camera, value) {
            this.ssgiSkyOcclusion = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIMaxDistance',
          type: 'float',
          phase: 1,
          default: 32,
          options: {
            label: 'MaxDistance',
            group: 'PostProcessing/SSGI',
            minValue: 0.1,
            maxValue: 512
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiMaxDistance;
          },
          set(this: Camera, value) {
            this.ssgiMaxDistance = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIThickness',
          type: 'float',
          phase: 1,
          default: 0.5,
          options: {
            label: 'Thickness',
            group: 'PostProcessing/SSGI',
            minValue: 0.001,
            maxValue: 8
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiThickness;
          },
          set(this: Camera, value) {
            this.ssgiThickness = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIStride',
          type: 'int',
          phase: 1,
          default: 1,
          options: {
            label: 'Stride',
            group: 'PostProcessing/SSGI',
            minValue: 1,
            maxValue: 16
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiStride;
          },
          set(this: Camera, value) {
            this.ssgiStride = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGIMaxRayIntensity',
          description: 'Maximum ray radiance after camera exposure in physical lighting mode',
          type: 'float',
          phase: 1,
          default: 10,
          options: {
            label: 'MaxRayIntensity',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 64
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiMaxRayIntensity;
          },
          set(this: Camera, value) {
            this.ssgiMaxRayIntensity = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGITemporalEnabled',
          type: 'bool',
          phase: 1,
          default: true,
          options: { label: 'Temporal', group: 'PostProcessing/SSGI' },
          get(this: Camera, value) {
            value.bool[0] = this.ssgiTemporal;
          },
          set(this: Camera, value) {
            this.ssgiTemporal = value.bool[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGITemporalWeight',
          type: 'float',
          phase: 1,
          default: 0.94,
          options: {
            label: 'TemporalWeight',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 0.99
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiTemporalWeight;
          },
          set(this: Camera, value) {
            this.ssgiTemporalWeight = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI && this.ssgiTemporal;
          }
        },
        {
          name: 'SSGIDepthReject',
          type: 'float',
          phase: 1,
          default: 0.5,
          options: {
            label: 'DepthReject',
            group: 'PostProcessing/SSGI',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiDepthReject;
          },
          set(this: Camera, value) {
            this.ssgiDepthReject = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSGINormalReject',
          type: 'float',
          phase: 1,
          default: 0.75,
          options: {
            label: 'NormalReject',
            group: 'PostProcessing/SSGI',
            minValue: -1,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.ssgiNormalReject;
          },
          set(this: Camera, value) {
            this.ssgiNormalReject = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSGI;
          }
        },
        {
          name: 'SSREnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/SSR'
          },
          get(this: Camera, value) {
            value.bool[0] = this.SSR;
          },
          set(this: Camera, value) {
            this.SSR = value.bool[0];
          }
        },
        {
          name: 'SSRMaxRoughness',
          type: 'float',
          phase: 1,
          default: 0.55,
          options: {
            label: 'RoughnessThreshold',
            group: 'PostProcessing/SSR',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrMaxRoughness;
          },
          set(this: Camera, value) {
            this.ssrMaxRoughness = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRMaxDistance',
          type: 'float',
          phase: 1,
          default: 64,
          options: {
            label: 'MaxDistance',
            group: 'PostProcessing/SSR',
            minValue: 0,
            maxValue: 9999
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrMaxDistance;
          },
          set(this: Camera, value) {
            this.ssrMaxDistance = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRMaxSteps',
          type: 'int',
          phase: 1,
          default: 96,
          options: {
            label: 'MaxSteps',
            group: 'PostProcessing/SSR',
            minValue: 1,
            maxValue: 2000
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrIterations;
          },
          set(this: Camera, value) {
            this.ssrIterations = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRThickness',
          type: 'float',
          phase: 1,
          default: 0.9,
          options: {
            label: 'Thickness',
            group: 'PostProcessing/SSR',
            minValue: 0,
            maxValue: 8
          },
          description:
            'How far behind an object a reflected ray passing it still shows it, with the Hierarchical trace method. Raise it if reflected objects break up with gaps or stripes; lower it if reflections trail smears or show colors from the backs of objects',
          // Read by the hierarchical trace only
          isHidden(this: Camera) {
            return this.ssrTraceMethod !== 'hierarchical';
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrThickness;
          },
          set(this: Camera, value) {
            this.ssrThickness = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRHalfResolution',
          type: 'bool',
          phase: 1,
          default: true,
          options: {
            label: 'HalfResolution',
            group: 'PostProcessing/SSR'
          },
          get(this: Camera, value) {
            value.bool[0] = this.ssrHalfResolution;
          },
          set(this: Camera, value) {
            this.ssrHalfResolution = value.bool[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRTraceMethod',
          type: 'string',
          phase: 1,
          default: 'march',
          options: {
            label: 'TraceMethod',
            group: 'PostProcessing/SSR',
            enum: { labels: ['Hierarchical', 'Fixed step'], values: ['hierarchical', 'march'] }
          },
          get(this: Camera, value) {
            value.str[0] = this.ssrTraceMethod;
          },
          set(this: Camera, value) {
            this.ssrTraceMethod = value.str[0] as SSRTraceMethod;
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRBRDFBias',
          type: 'float',
          phase: 1,
          default: 0.3,
          options: {
            label: 'BRDFBias',
            group: 'PostProcessing/SSR',
            minValue: 0,
            maxValue: 0.95
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrBRDFBias;
          },
          set(this: Camera, value) {
            this.ssrBRDFBias = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRTemporal',
          type: 'bool',
          phase: 1,
          default: true,
          options: {
            label: 'Temporal',
            group: 'PostProcessing/SSR'
          },
          get(this: Camera, value) {
            value.bool[0] = this.ssrTemporal;
          },
          set(this: Camera, value) {
            this.ssrTemporal = value.bool[0];
          },
          isValid(this: Camera) {
            return this.SSR;
          }
        },
        {
          name: 'SSRTemporalWeight',
          type: 'float',
          phase: 1,
          default: 0.95,
          options: {
            label: 'TemporalWeight',
            group: 'PostProcessing/SSR',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.ssrTemporalWeight;
          },
          set(this: Camera, value) {
            this.ssrTemporalWeight = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSR && this.ssrTemporal;
          }
        },
        {
          name: 'SSSEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/SSS'
          },
          get(this: Camera, value) {
            value.bool[0] = this.SSS;
          },
          set(this: Camera, value) {
            this.SSS = value.bool[0];
          }
        },
        {
          name: 'SSSQualityPreset',
          type: 'string',
          phase: 0,
          default: 'balanced',
          options: {
            label: 'QualityPreset',
            group: 'PostProcessing/SSS',
            enum: {
              labels: ['Quality', 'Balanced', 'Performance'],
              values: ['quality', 'balanced', 'performance']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.sssQualityPreset;
          },
          set(this: Camera, value) {
            this.sssQualityPreset = value.str[0] as SSSQualityPreset;
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSBlurScale',
          type: 'float',
          phase: 0,
          default: 11,
          options: {
            label: 'BlurScale',
            group: 'PostProcessing/SSS',
            minValue: 0,
            maxValue: 64
          },
          get(this: Camera, value) {
            value.num[0] = this.sssBlurScale;
          },
          set(this: Camera, value) {
            this.sssBlurScale = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSStrength',
          type: 'float',
          phase: 0,
          default: 0.65,
          options: {
            label: 'Strength',
            group: 'PostProcessing/SSS',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.sssStrength;
          },
          set(this: Camera, value) {
            this.sssStrength = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSTransmissionStrength',
          type: 'float',
          phase: 0,
          default: 0.18,
          options: {
            label: 'Transmission',
            group: 'PostProcessing/SSS',
            minValue: 0,
            maxValue: 4
          },
          get(this: Camera, value) {
            value.num[0] = this.sssTransmissionStrength;
          },
          set(this: Camera, value) {
            this.sssTransmissionStrength = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSTransmissionPower',
          type: 'float',
          phase: 0,
          default: 2.1,
          options: {
            label: 'TransmissionPower',
            group: 'PostProcessing/SSS',
            minValue: 0.1,
            maxValue: 8
          },
          get(this: Camera, value) {
            value.num[0] = this.sssTransmissionPower;
          },
          set(this: Camera, value) {
            this.sssTransmissionPower = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSMultiScatter',
          type: 'float',
          phase: 0,
          default: 0.08,
          options: {
            label: 'MultiScatter',
            group: 'PostProcessing/SSS',
            minValue: 0,
            maxValue: 2
          },
          get(this: Camera, value) {
            value.num[0] = this.sssMultiScatter;
          },
          set(this: Camera, value) {
            this.sssMultiScatter = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSSDebugView',
          type: 'string',
          phase: 0,
          default: 'none',
          options: {
            label: 'DebugView',
            group: 'PostProcessing/SSS',
            enum: {
              labels: [
                'None',
                'ScatterMask',
                'ScatterSoftness',
                'ScatterRadius',
                'ScatterFalloff',
                'ProfileEnergy',
                'ProfileTransmission',
                'ProfileBoundary',
                'Diffuse',
                'Blur',
                'ScreenThinness',
                'ThinTransmissionMask',
                'ThinLighting',
                'TransmissionShadow'
              ],
              values: [
                'none',
                'scatter_mask',
                'scatter_softness',
                'scatter_radius',
                'scatter_falloff',
                'profile_energy',
                'profile_transmission',
                'profile_boundary',
                'diffuse',
                'blur',
                'screen_thinness',
                'thin_transmission_mask',
                'thin_lighting',
                'transmission_shadow'
              ]
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.sssDebugView;
          },
          set(this: Camera, value) {
            this.sssDebugView = value.str[0] as SSSDebugView;
          },
          isValid(this: Camera) {
            return this.SSS;
          }
        },
        {
          name: 'SSAOEnabled',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Enabled',
            group: 'PostProcessing/SSAO'
          },
          get(this: Camera, value) {
            value.bool[0] = this.SSAO;
          },
          set(this: Camera, value) {
            this.SSAO = value.bool[0];
          }
        },
        {
          name: 'SSAOQuality',
          type: 'string',
          phase: 0,
          default: 'auto',
          options: {
            label: 'Quality',
            group: 'PostProcessing/SSAO',
            enum: {
              labels: ['Auto', 'Low', 'Medium', 'High'],
              values: ['auto', 'low', 'medium', 'high']
            }
          },
          get(this: Camera, value) {
            value.str[0] = this.SSAOQuality;
          },
          set(this: Camera, value) {
            this.SSAOQuality = value.str[0] as GTAOQuality;
          },
          isValid(this: Camera) {
            return this.SSAO;
          }
        },
        {
          name: 'SSAOThickness',
          type: 'float',
          phase: 0,
          default: 0,
          options: {
            label: 'Thickness',
            group: 'PostProcessing/SSAO',
            minValue: 0,
            maxValue: 1
          },
          get(this: Camera, value) {
            value.num[0] = this.SSAOThickness;
          },
          set(this: Camera, value) {
            this.SSAOThickness = value.num[0];
          },
          isValid(this: Camera) {
            return this.SSAO;
          }
        },
        {
          name: 'SSAODebugView',
          type: 'bool',
          phase: 0,
          default: false,
          options: {
            label: 'Debug View',
            group: 'PostProcessing/SSAO'
          },
          get(this: Camera, value) {
            value.bool[0] = this.SSAODebugView;
          },
          set(this: Camera, value) {
            this.SSAODebugView = value.bool[0];
          },
          isValid(this: Camera) {
            return this.SSAO;
          }
        },
        {
          name: 'SSAOOcclusionRadius',
          type: 'float',
          phase: 0,
          default: 0.25,
          options: {
            label: 'Occlusion Radius',
            group: 'PostProcessing/SSAO'
          },
          get(this: Camera, value) {
            value.num[0] = this.SSAOOcclusionRadius;
          },
          set(this: Camera, value) {
            this.SSAOOcclusionRadius = value.num[0];
          }
        },
        {
          name: 'SSAOBias',
          type: 'float',
          phase: 0,
          default: 0.05,
          options: {
            label: 'Bias',
            group: 'PostProcessing/SSAO'
          },
          get(this: Camera, value) {
            value.num[0] = this.SSAOBias;
          },
          set(this: Camera, value) {
            this.SSAOBias = value.num[0];
          }
        },
        {
          name: 'SSAOIntensity',
          type: 'float',
          phase: 0,
          default: 1,
          options: {
            label: 'Intensity',
            group: 'PostProcessing/SSAO'
          },
          get(this: Camera, value) {
            value.num[0] = this.SSAOIntensity;
          },
          set(this: Camera, value) {
            this.SSAOIntensity = value.num[0];
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getPerspectiveCameraClass(): SerializableClass {
  return {
    ctor: PerspectiveCamera,
    parent: Camera,
    name: 'PerspectiveCamera',
    createFunc(ctx: SceneNode) {
      const node = new PerspectiveCamera(ctx.scene);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'ProjectionMode',
          type: 'string',
          phase: 0,
          default: 'fov',
          options: {
            enum: {
              labels: ['Field of View', 'Physical Lens'],
              values: ['fov', 'physical']
            }
          },
          get(this: PerspectiveCamera, value) {
            value.str[0] = this.projectionMode;
          },
          set(this: PerspectiveCamera, value) {
            this.projectionMode = value.str[0] as CameraProjectionMode;
          }
        },
        {
          name: 'FovVertical',
          type: 'float',
          default: Math.PI / 3,
          options: {
            minValue: 0,
            maxValue: Math.PI
          },
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.fovY;
          },
          set(this: PerspectiveCamera, value) {
            this.fovY = value.num[0];
          },
          isHidden(this: PerspectiveCamera) {
            return this.projectionMode === 'physical';
          }
        },
        {
          name: 'FocalLength',
          description: 'Physical focal length in millimeters',
          type: 'float',
          default: 50,
          options: {
            minValue: 0.1,
            maxValue: 2000,
            animatable: true
          },
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.focalLengthMm;
          },
          set(this: PerspectiveCamera, value) {
            this.focalLengthMm = value.num[0];
          },
          isHidden(this: PerspectiveCamera) {
            return this.projectionMode !== 'physical';
          }
        },
        {
          name: 'SensorWidth',
          description: 'Physical sensor width in millimeters',
          type: 'float',
          default: 36,
          options: {
            minValue: 0.1,
            maxValue: 200,
            animatable: true
          },
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.sensorWidthMm;
          },
          set(this: PerspectiveCamera, value) {
            this.sensorWidthMm = value.num[0];
          },
          isHidden(this: PerspectiveCamera) {
            return this.projectionMode !== 'physical';
          }
        },
        {
          name: 'SensorHeight',
          description: 'Physical sensor height in millimeters',
          type: 'float',
          default: 24,
          options: {
            minValue: 0.1,
            maxValue: 200,
            animatable: true
          },
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.sensorHeightMm;
          },
          set(this: PerspectiveCamera, value) {
            this.sensorHeightMm = value.num[0];
          },
          isHidden(this: PerspectiveCamera) {
            return this.projectionMode !== 'physical';
          }
        },
        {
          name: 'SensorFit',
          type: 'string',
          default: 'horizontal',
          options: {
            enum: {
              labels: ['Horizontal', 'Vertical'],
              values: ['horizontal', 'vertical']
            }
          },
          get(this: PerspectiveCamera, value) {
            value.str[0] = this.sensorFit;
          },
          set(this: PerspectiveCamera, value) {
            this.sensorFit = value.str[0] as CameraSensorFit;
          },
          isHidden(this: PerspectiveCamera) {
            return this.projectionMode !== 'physical';
          }
        },
        {
          name: 'Near',
          type: 'float',
          default: 1,
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.near;
          },
          set(this: PerspectiveCamera, value) {
            this.near = value.num[0];
          }
        },
        {
          name: 'Far',
          type: 'float',
          default: 1000,
          get(this: PerspectiveCamera, value) {
            value.num[0] = this.far;
          },
          set(this: PerspectiveCamera, value) {
            this.far = value.num[0];
          }
        },
        {
          name: 'AutoAspect',
          type: 'bool',
          default: true,
          get(this: PerspectiveCamera, value) {
            value.bool[0] = this.autoAspect;
          },
          set(this: PerspectiveCamera, value) {
            this.autoAspect = value.bool[0];
          }
        }
      ]);
    }
  };
}

/** @internal */
export function getOrthoCameraClass(): SerializableClass {
  return {
    ctor: OrthoCamera,
    parent: Camera,
    name: 'OrthoCamera',
    createFunc(ctx: SceneNode) {
      const node = new OrthoCamera(ctx.scene!);
      node.parent = ctx;
      return { obj: node };
    },
    getProps() {
      return defineProps([
        {
          name: 'Left',
          type: 'float',
          default: -1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.left;
          },
          set(this: OrthoCamera, value) {
            this.left = value.num[0];
          }
        },
        {
          name: 'Right',
          type: 'float',
          default: 1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.right;
          },
          set(this: OrthoCamera, value) {
            this.right = value.num[0];
          }
        },
        {
          name: 'Bottom',
          type: 'float',
          default: -1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.bottom;
          },
          set(this: OrthoCamera, value) {
            this.bottom = value.num[0];
          }
        },
        {
          name: 'Top',
          type: 'float',
          default: 1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.top;
          },
          set(this: OrthoCamera, value) {
            this.top = value.num[0];
          }
        },
        {
          name: 'Near',
          type: 'float',
          default: -1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.near;
          },
          set(this: OrthoCamera, value) {
            this.near = value.num[0];
          }
        },
        {
          name: 'Far',
          type: 'float',
          default: 1,
          get(this: OrthoCamera, value) {
            value.num[0] = this.far;
          },
          set(this: OrthoCamera, value) {
            this.far = value.num[0];
          }
        }
      ]);
    }
  };
}
