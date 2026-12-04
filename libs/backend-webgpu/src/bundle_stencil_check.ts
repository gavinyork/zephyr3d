/**
 * Whether draws replayed from a render bundle use the stencil reference set on the render pass.
 *
 * @remarks
 * A render bundle cannot set the stencil reference, so its draws use the pass's current one.
 * Some browsers have them use 0 instead (Firefox 161), silently: a bundled draw writing the
 * stencil with `replace` writes 0. Checked by drawing once with a 1×1 target, as that is the
 * only way to tell.
 *
 * @param device - The device to check
 * @returns False if the bundled draw wrote the wrong stencil value; true otherwise, including
 * when the check itself could not run
 * @internal
 */
export async function checkRenderBundleStencilReference(device: GPUDevice): Promise<boolean> {
  const REFERENCE = 0x80;
  const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus-stencil8';
  const COLOR_FORMAT: GPUTextureFormat = 'rgba8unorm';
  let color: GPUTexture | null = null;
  let depthStencil: GPUTexture | null = null;
  let readback: GPUBuffer | null = null;
  let scopePopped = false;
  device.pushErrorScope('validation');
  try {
    const module = device.createShaderModule({
      code: `
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
          return vec4f(p[i], 0.5, 1.0);
        }
        @fragment fn fs() -> @location(0) vec4f { return vec4f(1.0); }`
    });
    const face: GPUStencilFaceState = {
      compare: 'always',
      passOp: 'replace',
      failOp: 'keep',
      depthFailOp: 'keep'
    };
    const pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: COLOR_FORMAT }] },
      depthStencil: {
        format: DEPTH_FORMAT,
        depthWriteEnabled: false,
        depthCompare: 'always',
        stencilFront: face,
        stencilBack: face,
        stencilReadMask: REFERENCE,
        stencilWriteMask: REFERENCE
      }
    });
    color = device.createTexture({
      size: [1, 1],
      format: COLOR_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT
    });
    depthStencil = device.createTexture({
      size: [1, 1],
      format: DEPTH_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    });
    readback = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const bundleEncoder = device.createRenderBundleEncoder({
      colorFormats: [COLOR_FORMAT],
      depthStencilFormat: DEPTH_FORMAT
    });
    bundleEncoder.setPipeline(pipeline);
    bundleEncoder.draw(3);
    const bundle = bundleEncoder.finish();
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: color.createView(), loadOp: 'clear', storeOp: 'discard' }],
      depthStencilAttachment: {
        view: depthStencil.createView(),
        depthLoadOp: 'clear',
        depthClearValue: 1,
        depthStoreOp: 'discard',
        stencilLoadOp: 'clear',
        stencilClearValue: 0,
        stencilStoreOp: 'store'
      }
    });
    pass.setStencilReference(REFERENCE);
    pass.executeBundles([bundle]);
    pass.end();
    encoder.copyTextureToBuffer(
      { texture: depthStencil, aspect: 'stencil-only' },
      { buffer: readback, bytesPerRow: 256 },
      [1, 1]
    );
    device.queue.submit([encoder.finish()]);
    scopePopped = true;
    if (await device.popErrorScope()) {
      return true;
    }
    // A lost device never maps the buffer; the check does not hold up device creation for it
    const buffer = readback;
    const mapped = await Promise.race([
      buffer.mapAsync(GPUMapMode.READ).then(
        () => true,
        () => false
      ),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000))
    ]);
    if (!mapped) {
      return true;
    }
    const value = new Uint8Array(buffer.getMappedRange(0, 4))[0];
    buffer.unmap();
    return value === REFERENCE;
  } catch {
    if (!scopePopped) {
      await device.popErrorScope().catch(() => null);
    }
    return true;
  } finally {
    color?.destroy();
    depthStencil?.destroy();
    readback?.destroy();
  }
}
