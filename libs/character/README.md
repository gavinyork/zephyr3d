# @zephyr3d/character

> Part of [Zephyr3D](https://github.com/gavinyork/zephyr3d) — bringing advanced real-time rendering techniques to the browser.
> A WebGPU-first TypeScript engine with skin, hair, water and terrain rendering, a single-source
> shader system, and a visual editor.

Climbing, vaulting and other moves of characters for Zephyr3D. It finds what can be climbed in front of a
character, without anything being marked in the level, and has one move at a time take the character over:
getting onto and over obstacles, hanging from ledges and climbing ladders are built in, and your own moves
work the same way. Walking, running and jumping stay in your own script.

It needs a physics backend such as [`@zephyr3d/physics-rapier`](https://www.npmjs.com/package/@zephyr3d/physics-rapier).

## Installation

```bash
npm install --save @zephyr3d/character @zephyr3d/physics-rapier
```

## Links

- [Documentation](https://zephyr3d.org/doc/)
- [Demos](https://zephyr3d.org/en/demos.html)
- [Online editor](https://zephyr3d.org/editor/)
- [API reference](https://zephyr3d.org/doc/api/)
- [GitHub](https://github.com/gavinyork/zephyr3d)

Zephyr3D has not reached 1.0 yet and APIs may change between minor versions, so pin your versions.

## License

MIT
