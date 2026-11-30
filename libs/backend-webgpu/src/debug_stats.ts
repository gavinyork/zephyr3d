/**
 * Counters of one kind of GPU object.
 * @internal
 */
export interface GPUObjectCategoryStats {
  /** Objects neither destroyed nor garbage collected yet */
  alive: number;
  /** Bytes of the alive objects, where known */
  bytes: number;
  created: number;
  destroyed: number;
  /** Objects garbage collected without destroy() having been called */
  collected: number;
}

/**
 * Snapshot of {@link GPUResourceDebugStats}.
 * @internal
 */
export interface GPUResourceDebugSnapshot {
  buffers: Record<string, GPUObjectCategoryStats>;
  textures: GPUObjectCategoryStats;
  bindGroups: GPUObjectCategoryStats;
  /** Bind group labels with the most alive objects */
  topBindGroupLabels: { label: string; alive: number; created: number }[];
  /** Most frequent callers creating bind groups, sampled every 64th creation */
  topBindGroupCallers: { callers: string; samples: number }[];
  /** mapAsync() calls not settled yet, per buffer category */
  pendingMaps: Record<string, number>;
  /** Frames submitted and not reported done by the GPU yet */
  framesInFlight: number;
  /** Largest framesInFlight seen since the previous snapshot */
  maxFramesInFlight: number;
}

interface Token {
  stats: GPUObjectCategoryStats;
  bytes: number;
  alive: boolean;
}

function newStats(): GPUObjectCategoryStats {
  return { alive: 0, bytes: 0, created: 0, destroyed: 0, collected: 0 };
}

// ES2021 global, outside this package's lib setting
declare const FinalizationRegistry: new <T>(cleanup: (held: T) => void) => {
  register(target: object, held: T): void;
};

/**
 * Debug-only bookkeeping of the GPU objects the device creates, including those that bypass the
 * resource wrappers (staging, readback and query buffers) and so do not show in
 * `getGPUObjects()`. It patches `destroy()` and `mapAsync()` on the tracked instances, so it is
 * only installed on request, see WebGPUDevice.enableResourceDebugStats.
 * @internal
 */
export class GPUResourceDebugStats {
  private readonly _buffers = new Map<string, GPUObjectCategoryStats>();
  private readonly _textures = newStats();
  private readonly _bindGroups = newStats();
  private readonly _bindGroupsByLabel = new Map<string, GPUObjectCategoryStats>();
  private readonly _bindGroupCallers = new Map<string, number>();
  private _bindGroupSample = 0;
  private readonly _pendingMaps = new Map<string, number>();
  private _framesSubmitted = 0;
  private _framesCompleted = 0;
  private _maxFramesInFlight = 0;
  private readonly _registry = new FinalizationRegistry<Token>((token) => {
    if (token.alive) {
      token.alive = false;
      token.stats.alive--;
      token.stats.bytes -= token.bytes;
      token.stats.collected++;
    }
  });
  trackBuffer(buffer: GPUBuffer, bytes: number, category: string) {
    let stats = this._buffers.get(category);
    if (!stats) {
      stats = newStats();
      this._buffers.set(category, stats);
    }
    const token = this.track(buffer, stats, bytes);
    const destroy = buffer.destroy.bind(buffer);
    buffer.destroy = () => {
      this.release(token);
      destroy();
    };
    const mapAsync = buffer.mapAsync.bind(buffer);
    buffer.mapAsync = ((mode: number, offset?: number, size?: number) => {
      this._pendingMaps.set(category, (this._pendingMaps.get(category) ?? 0) + 1);
      const settle = () => {
        this._pendingMaps.set(category, this._pendingMaps.get(category)! - 1);
      };
      const promise = mapAsync(mode, offset, size);
      promise.then(settle, settle);
      return promise;
    }) as GPUBuffer['mapAsync'];
  }
  trackTexture(texture: GPUTexture) {
    const token = this.track(texture, this._textures, 0);
    const destroy = texture.destroy.bind(texture);
    texture.destroy = () => {
      this.release(token);
      destroy();
    };
  }
  trackBindGroup(bindGroup: GPUBindGroup, label: string) {
    this.track(bindGroup, this._bindGroups, 0);
    let stats = this._bindGroupsByLabel.get(label);
    if (!stats) {
      stats = newStats();
      this._bindGroupsByLabel.set(label, stats);
    }
    this.track(bindGroup, stats, 0);
    // Who creates them: every 64th creation, the first callers outside the device layers
    if ((this._bindGroupSample++ & 63) === 0) {
      const callers = (new Error().stack ?? '')
        .split('\n')
        .slice(1)
        .filter((line) => !/backend-webgpu|libs\/device\/|debug_stats/.test(line))
        .slice(0, 4)
        .map((line) =>
          line
            .trim()
            .replace(/^at /, '')
            .replace(/https?:\/\/[^)]*?\/(libs|utility)\//, '$1/')
            .replace(/\?[^:)]*/, '')
        )
        .join(' < ');
      this._bindGroupCallers.set(callers, (this._bindGroupCallers.get(callers) ?? 0) + 1);
    }
  }
  /** Call after each frame's submit */
  frameSubmitted(queue: GPUQueue) {
    this._framesSubmitted++;
    this._maxFramesInFlight = Math.max(
      this._maxFramesInFlight,
      this._framesSubmitted - this._framesCompleted
    );
    const done = () => {
      this._framesCompleted++;
    };
    queue.onSubmittedWorkDone().then(done, done);
  }
  snapshot(): GPUResourceDebugSnapshot {
    const framesInFlight = this._framesSubmitted - this._framesCompleted;
    const snapshot: GPUResourceDebugSnapshot = {
      buffers: Object.fromEntries([...this._buffers].map(([k, v]) => [k, { ...v }])),
      textures: { ...this._textures },
      bindGroups: { ...this._bindGroups },
      topBindGroupLabels: [...this._bindGroupsByLabel]
        .sort((a, b) => b[1].alive - a[1].alive)
        .slice(0, 5)
        .map(([label, s]) => ({ label, alive: s.alive, created: s.created })),
      topBindGroupCallers: [...this._bindGroupCallers]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([callers, samples]) => ({ callers, samples })),
      pendingMaps: Object.fromEntries(this._pendingMaps),
      framesInFlight,
      maxFramesInFlight: Math.max(this._maxFramesInFlight, framesInFlight)
    };
    this._maxFramesInFlight = framesInFlight;
    return snapshot;
  }
  private track(obj: object, stats: GPUObjectCategoryStats, bytes: number): Token {
    const token: Token = { stats, bytes, alive: true };
    stats.alive++;
    stats.bytes += bytes;
    stats.created++;
    this._registry.register(obj, token);
    return token;
  }
  private release(token: Token) {
    if (token.alive) {
      token.alive = false;
      token.stats.alive--;
      token.stats.bytes -= token.bytes;
      token.stats.destroyed++;
    }
  }
}
