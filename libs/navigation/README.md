# @zephyr3d/navigation

> Part of [Zephyr3D](https://github.com/gavinyork/zephyr3d) — bringing advanced real-time rendering techniques to the browser.
> A WebGPU-first TypeScript engine with skin, hair, water and terrain rendering, a single-source
> shader system, and a visual editor.

Nav meshes and pathfinding for Zephyr3D: works out where characters can walk in a scene, and finds
their way. Built on [Recast & Detour](https://github.com/recastnavigation/recastnavigation) through
[recast-navigation-js](https://github.com/isaac-mason/recast-navigation-js).

## Installation

```bash
npm install --save @zephyr3d/navigation
```

## Usage

```ts
import { Vector3 } from '@zephyr3d/base';
import { NavAgent, NavMeshVolume } from '@zephyr3d/scene';
import { buildNavMesh, initNavigation } from '@zephyr3d/navigation';

await initNavigation();

const volume = new NavMeshVolume(scene);
volume.size = new Vector3(80, 10, 80);
volume.navMesh = await buildNavMesh(volume);

const path = scene.navigation.findPath(from, to);

// Walks around obstacles and others, also after something that moves
enemy.navAgent = new NavAgent();
const result = await enemy.navAgent.moveTo(player);
```

## Links

- [Documentation](https://zephyr3d.org/doc/)
- [Demos](https://zephyr3d.org/en/demos.html)
- [Online editor](https://zephyr3d.org/editor/)
- [API reference](https://zephyr3d.org/doc/api/)
- [GitHub](https://github.com/gavinyork/zephyr3d)

Zephyr3D has not reached 1.0 yet and APIs may change between minor versions, so pin your versions.

## License

MIT. The files in `dist/recast` contain recast-navigation (MIT) and Recast & Detour (zlib); their
licenses are in `dist/recast/LICENSE`.
