/** Changes counted so far */
let tag = 0;

/**
 * Counts the changes of {@link MeshMaterial.letsLightThrough} of all materials: a material does not
 * know the meshes made of it, so what depends on it compares the count with the one it saw last.
 *
 * @internal
 */
export function getLightPassageTag() {
  return tag;
}

/** Tells that what {@link MeshMaterial.letsLightThrough} returns is another than before. @internal */
export function lightPassageChanged() {
  tag++;
}
