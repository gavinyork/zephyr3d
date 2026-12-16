import type { Texture2DArray } from '@zephyr3d/device';
import { getDevice } from '../../app/api';
import { LTC_AMP_LUT_F16_BASE64, LTC_LUT_SIZE, LTC_MAT_LUT_F16_BASE64 } from './ltcdata';

const LUT_SIZE = LTC_LUT_SIZE;
/** Layer of {@link getLTCLUT} holding the inverse matrix coefficients */
export const LTC_LUT_LAYER_MATRIX = 0;
/** Layer of {@link getLTCLUT} holding the norm and the Fresnel term */
export const LTC_LUT_LAYER_AMPLITUDE = 1;
let ltcLut: Texture2DArray | null = null;

function decodeBase64(base64: string) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const out: number[] = [];
  let i = 0;
  while (i < clean.length) {
    const enc1 = chars.indexOf(clean.charAt(i++));
    const enc2 = chars.indexOf(clean.charAt(i++));
    const enc3 = chars.indexOf(clean.charAt(i++));
    const enc4 = chars.indexOf(clean.charAt(i++));
    const chr1 = (enc1 << 2) | (enc2 >> 4);
    const chr2 = ((enc2 & 15) << 4) | (enc3 >> 2);
    const chr3 = ((enc3 & 3) << 6) | enc4;
    out.push(chr1);
    if (enc3 !== 64) {
      out.push(chr2);
    }
    if (enc4 !== 64) {
      out.push(chr3);
    }
  }
  return new Uint8Array(out);
}

// The LTC coefficients are signed and exceed 1 (the inverse matrix's z scale reaches ~1.66, and
// grazing angles need negative skew terms), and near-mirror roughness needs values around 1e-5, so
// the tables must stay floating point: an 8-bit unorm copy clamps the negatives, saturates at 1 and
// quantizes the low-roughness column to a singular matrix, which zeroes glossy reflections.
function decodeTable(base64: string, name: string) {
  const bytes = decodeBase64(base64);
  if (bytes.byteLength !== LUT_SIZE * LUT_SIZE * 4 * 2) {
    throw new Error(`decodeTable(): invalid LTC LUT size for ${name}`);
  }
  // Rebuild the halves from explicit little-endian byte pairs rather than aliasing the buffer,
  // so the result does not depend on host endianness or the byte offset of the decoded array.
  const data = new Uint16Array(LUT_SIZE * LUT_SIZE * 4);
  for (let i = 0; i < data.length; i++) {
    data[i] = bytes[i * 2] | (bytes[i * 2 + 1] << 8);
  }
  return data;
}

/**
 * The rect light LTC tables, the two of them layers of one array texture, see
 * {@link LTC_LUT_LAYER_MATRIX} and {@link LTC_LUT_LAYER_AMPLITUDE}: one texture unit where WebGL 2
 * gives a fragment shader 16.
 */
export function getLTCLUT() {
  if (!ltcLut) {
    const layerSize = LUT_SIZE * LUT_SIZE * 4;
    const data = new Uint16Array(layerSize * 2);
    data.set(decodeTable(LTC_MAT_LUT_F16_BASE64, 'LTC_Mat'), layerSize * LTC_LUT_LAYER_MATRIX);
    data.set(decodeTable(LTC_AMP_LUT_F16_BASE64, 'LTC_Amp'), layerSize * LTC_LUT_LAYER_AMPLITUDE);
    ltcLut = getDevice().createTexture2DArray('rgba16f', LUT_SIZE, LUT_SIZE, 2, { mipmapping: false })!;
    ltcLut.update(data, 0, 0, 0, LUT_SIZE, LUT_SIZE, 2);
    ltcLut.name = 'LTC_LUT';
  }
  return ltcLut;
}
