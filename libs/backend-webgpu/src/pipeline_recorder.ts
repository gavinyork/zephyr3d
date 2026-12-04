import type { Nullable } from '@zephyr3d/base';
import type { PipelineCacheData, PipelineRecorder } from '@zephyr3d/device';
import type { WebGPUDevice } from './device';
import type { WebGPUProgram } from './gpuprogram_webgpu';
import type { WebGPUComputePipelineRecord, WebGPURenderPipelineRecord } from './pipeline_cache';
import { getFrameBufferContentHash, getRenderPipelineContentHash } from './pipeline_cache';
import { hashString } from './content_hash';

/** Version of the pipeline cache files this backend writes and reads */
export const PIPELINE_CACHE_VERSION = 1;

/**
 * A bind group layout as stored in a pipeline cache file
 * @internal
 */
export type WebGPUPipelineLayoutRecord = {
  /** Content of the layout, the key the bind group layout cache shares it by */
  key: string;
  desc: GPUBindGroupLayoutDescriptor;
};

/**
 * A device profile pipelines were recorded under, as stored in a pipeline cache file
 * @internal
 */
export type WebGPUDeviceProfileRecord = {
  name: string;
  features: string[];
  /** Limits of the device; empty for profiles from files written before limits were stored */
  limits: Record<string, number>;
};

type TagRecords = {
  render: Map<string, WebGPURenderPipelineRecord>;
  compute: Map<string, WebGPUComputePipelineRecord>;
};

/** Name of the profile of a device standing in for no other */
const DEFAULT_PROFILE_NAME = 'default';

/**
 * The features and limits of a device, which the paths the engine takes depend on
 * @internal
 */
export function getDeviceProfileRecord(device: WebGPUDevice): WebGPUDeviceProfileRecord {
  const limits: Record<string, number> = {};
  const supported = device.device.limits as unknown as Record<string, unknown>;
  for (const name in supported) {
    const value = supported[name];
    if (typeof value === 'number') {
      limits[name] = value;
    }
  }
  return {
    name: device.profile?.name ?? DEFAULT_PROFILE_NAME,
    features: [...device.device.features].sort(),
    limits
  };
}

/**
 * Id of a profile, by its features and limits
 * @internal
 */
export function getDeviceProfileId(profile: WebGPUDeviceProfileRecord) {
  const limits = Object.keys(profile.limits)
    .sort()
    .map((name) => `${name}=${profile.limits[name]}`);
  return hashString(`${[...profile.features].sort().join(',')}|${limits.join(',')}`);
}

/** Whether two profiles have the same features, and the same values of the limits both list */
function isSameProfile(a: WebGPUDeviceProfileRecord, b: WebGPUDeviceProfileRecord) {
  if (
    a.features.length !== b.features.length ||
    a.features.some((feature) => !b.features.includes(feature))
  ) {
    return false;
  }
  return Object.keys(a.limits).every((name) => !(name in b.limits) || b.limits[name] === a.limits[name]);
}

/** Adds profile ids to those of a record */
function addProfiles(target: { profiles?: string[] }, profiles: string[]) {
  for (const id of profiles) {
    if (!target.profiles!.includes(id)) {
      target.profiles!.push(id);
    }
  }
}

/**
 * Key of a recorded render pipeline on a device; canvas pipelines take that device's
 * canvas formats, but keep the recorded sample count (alpha to coverage depends on it)
 * @internal
 */
export function getRenderRecordKey(record: WebGPURenderPipelineRecord, device: WebGPUDevice) {
  const frameBuffer = record.backbuffer
    ? getFrameBufferContentHash(
        [device.backbufferFormat],
        record.depth ? device.backbufferDepthFormat : '',
        record.samples
      )
    : getFrameBufferContentHash(record.colors, record.depth, record.samples);
  return getRenderPipelineContentHash(
    record.program,
    record.vertex,
    frameBuffer,
    record.primitiveType,
    record.primitive.stripIndexFormat,
    record.state,
    record.winding
  );
}

/** @internal */
export class WebGPUPipelineRecorder implements PipelineRecorder {
  private readonly _device: WebGPUDevice;
  private _depth: number;
  private readonly _tagStack: string[];
  private _records: Map<Nullable<string>, TagRecords>;
  private _renderKeys: Set<string>;
  private _computeKeys: Set<string>;
  private _sources: Map<string, string>;
  private _layouts: Map<string, WebGPUPipelineLayoutRecord>;
  /** Programs whose sources and layouts are stored */
  private _programs: Set<string>;
  /** Profiles of the pipelines, by id */
  private _profiles: Map<string, WebGPUDeviceProfileRecord>;
  /** The profile of this device, once it exists */
  private _profileId: Nullable<string>;
  constructor(device: WebGPUDevice) {
    this._device = device;
    this._depth = 0;
    this._tagStack = [];
    this._records = new Map();
    this._renderKeys = new Set();
    this._computeKeys = new Set();
    this._sources = new Map();
    this._layouts = new Map();
    this._programs = new Set();
    this._profiles = new Map();
    this._profileId = null;
  }
  get recording() {
    return this._depth > 0;
  }
  get count() {
    return this._renderKeys.size + this._computeKeys.size;
  }
  begin() {
    this._depth++;
  }
  end() {
    if (this._depth > 0) {
      this._depth--;
    }
  }
  pushTag(tag: string) {
    this._tagStack.push(tag);
  }
  popTag() {
    this._tagStack.pop();
  }
  tags() {
    const tags: Nullable<string>[] = [];
    for (const [tag, records] of this._records) {
      if (records.render.size + records.compute.size > 0) {
        tags.push(tag);
      }
    }
    return tags;
  }
  recordRender(key: string, record: WebGPURenderPipelineRecord, program: WebGPUProgram) {
    const records = this.getRecords(this.currentTag());
    const recorded = records.render.get(key);
    if (recorded) {
      // Recorded before, maybe under other profiles
      addProfiles(recorded, [this.getProfileId()]);
    } else {
      records.render.set(key, { ...record, profiles: [this.getProfileId()] });
      this._renderKeys.add(key);
      this.addProgram(program);
    }
  }
  recordCompute(key: string, record: WebGPUComputePipelineRecord, program: WebGPUProgram) {
    const records = this.getRecords(this.currentTag());
    const recorded = records.compute.get(key);
    if (recorded) {
      addProfiles(recorded, [this.getProfileId()]);
    } else {
      records.compute.set(key, { ...record, profiles: [this.getProfileId()] });
      this._computeKeys.add(key);
      this.addProgram(program);
    }
  }
  export(tag: Nullable<string>): PipelineCacheData {
    const records = this._records.get(tag);
    const render = records ? [...records.render.values()] : [];
    const compute = records ? [...records.compute.values()] : [];
    const sources: Record<string, string> = {};
    const layouts: Record<string, WebGPUPipelineLayoutRecord> = {};
    const profiles: Record<string, WebGPUDeviceProfileRecord> = {};
    const addProfileRecords = (ids: string[] | undefined) => {
      for (const id of ids ?? []) {
        profiles[id] = this._profiles.get(id)!;
      }
    };
    const addSource = (hash: string) => {
      if (hash) {
        sources[hash] = this._sources.get(hash)!;
      }
    };
    const addLayouts = (hashes: string[]) => {
      for (const hash of hashes) {
        layouts[hash] = this._layouts.get(hash)!;
      }
    };
    for (const record of render) {
      addSource(record.vs);
      addSource(record.fs);
      addLayouts(record.layouts);
      addProfileRecords(record.profiles);
    }
    for (const record of compute) {
      addSource(record.cs);
      addLayouts(record.layouts);
      addProfileRecords(record.profiles);
    }
    return {
      format: 'zephyr3d-pso',
      version: PIPELINE_CACHE_VERSION,
      backend: 'webgpu',
      tag,
      profile: {
        backbufferFormat: this._device.backbufferFormat,
        backbufferDepthFormat: this._device.backbufferDepthFormat,
        sampleCount: this._device.sampleCount,
        features: [...this._device.device.features].sort()
      },
      profiles,
      sources,
      layouts,
      render,
      compute
    };
  }
  merge(data: PipelineCacheData) {
    if (
      data?.format !== 'zephyr3d-pso' ||
      data.backend !== 'webgpu' ||
      data.version !== PIPELINE_CACHE_VERSION
    ) {
      console.warn(
        `Pipeline cache of ${data?.backend} version ${data?.version} skipped: this device reads webgpu version ${PIPELINE_CACHE_VERSION}`
      );
      return;
    }
    for (const hash in data.sources) {
      if (!this._sources.has(hash)) {
        this._sources.set(hash, data.sources[hash]);
      }
    }
    for (const hash in data.layouts) {
      if (!this._layouts.has(hash)) {
        this._layouts.set(hash, data.layouts[hash] as WebGPUPipelineLayoutRecord);
      }
    }
    const profileIds = this.mergeProfiles(data);
    const records = this.getRecords(data.tag ?? null);
    for (const record of data.render as WebGPURenderPipelineRecord[]) {
      const key = getRenderRecordKey(record, this._device);
      const ids = profileIds(record.profiles);
      const recorded = records.render.get(key);
      if (recorded) {
        addProfiles(recorded, ids);
      } else {
        records.render.set(key, { ...record, profiles: ids });
        this._renderKeys.add(key);
      }
    }
    for (const record of data.compute as WebGPUComputePipelineRecord[]) {
      const ids = profileIds(record.profiles);
      const recorded = records.compute.get(record.program);
      if (recorded) {
        addProfiles(recorded, ids);
      } else {
        records.compute.set(record.program, { ...record, profiles: ids });
        this._computeKeys.add(record.program);
      }
    }
  }
  clear() {
    this._records = new Map();
    this._renderKeys = new Set();
    this._computeKeys = new Set();
    this._sources = new Map();
    this._layouts = new Map();
    this._programs = new Set();
    this._profiles = new Map();
    this._profileId = null;
  }
  /**
   * Adds the profiles of earlier recordings. Those with the features and limits of this device
   * become its profile, as do files written before profiles were stored, if recorded with the
   * same features.
   * @returns What the profile ids of a merged record become
   */
  private mergeProfiles(data: PipelineCacheData) {
    const current = getDeviceProfileRecord(this._device);
    const currentId = this.getProfileId();
    const remap = new Map<string, string>();
    const add = (id: string, profile: WebGPUDeviceProfileRecord) => {
      if (isSameProfile(profile, current)) {
        remap.set(id, currentId);
      } else {
        remap.set(id, id);
        if (!this._profiles.has(id)) {
          this._profiles.set(id, profile);
        }
      }
    };
    const stored = (data.profiles ?? {}) as Record<string, WebGPUDeviceProfileRecord>;
    for (const id in stored) {
      add(id, stored[id]);
    }
    // Records without profiles: all under the one the file was recorded under
    const legacy: WebGPUDeviceProfileRecord = {
      name: DEFAULT_PROFILE_NAME,
      features: ((data.profile?.features as string[]) ?? []).slice().sort(),
      limits: {}
    };
    const legacyId = getDeviceProfileId(legacy);
    return (ids: string[] | undefined) => {
      if (!ids) {
        if (!remap.has(legacyId)) {
          add(legacyId, legacy);
        }
        return [remap.get(legacyId)!];
      }
      return [...new Set(ids.map((id) => remap.get(id) ?? id))];
    };
  }
  /** Id of the profile of this device, which the pipelines recorded from now on are under */
  private getProfileId() {
    if (!this._profileId) {
      const profile = getDeviceProfileRecord(this._device);
      this._profileId = getDeviceProfileId(profile);
      this._profiles.set(this._profileId, profile);
    }
    return this._profileId;
  }
  private currentTag() {
    return this._tagStack.length > 0 ? this._tagStack[this._tagStack.length - 1] : null;
  }
  private getRecords(tag: Nullable<string>) {
    let records = this._records.get(tag);
    if (!records) {
      records = { render: new Map(), compute: new Map() };
      this._records.set(tag, records);
    }
    return records;
  }
  private addProgram(program: WebGPUProgram) {
    const content = program.getContent();
    if (this._programs.has(content.hash)) {
      return;
    }
    this._programs.add(content.hash);
    if (content.vs) {
      this._sources.set(content.vs, program.getShaderSource('vertex')!);
    }
    if (content.fs) {
      this._sources.set(content.fs, program.getShaderSource('fragment')!);
    }
    if (content.cs) {
      this._sources.set(content.cs, program.getShaderSource('compute')!);
    }
    program.bindGroupLayouts.forEach((layout, index) => {
      const key = content.layouts[index];
      const hash = hashString(key);
      if (!this._layouts.has(hash)) {
        this._layouts.set(hash, { key, desc: this._device.fetchBindGroupLayout(layout)[0] });
      }
    });
  }
}
