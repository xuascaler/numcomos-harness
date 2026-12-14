import { type Canvas, createCanvas, loadImage } from '@napi-rs/canvas';

import type { EditingImage, EditingImageCodec } from '../../main/libs/imageEditing';

type Size = { width: number; height: number };
function image(canvas: Canvas): EditingImage {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  const draw = (source: Size & { x: number; y: number }, size: Size) => {
    const output = createCanvas(size.width, size.height);
    output.getContext('2d').drawImage(canvas, source.x, source.y, source.width, source.height, 0, 0, size.width, size.height);
    return image(output);
  };
  return {
    isEmpty: () => !width || !height,
    getSize: () => ({ width, height }),
    toPNG: () => canvas.toBuffer('image/png'),
    toJPEG: quality => canvas.toBuffer('image/jpeg', quality),
    crop: rect => draw(rect, rect),
    resize: size => draw({ width, height, x: 0, y: 0 }, size),
    toBitmap() {
      const { data } = ctx.getImageData(0, 0, width, height);
      const bytes = Buffer.alloc(data.length);
      // Desktop mask and matte algorithms use premultiplied BGRA pixels.
      for (let i = 0; i < bytes.length; i += 4) {
        const alpha = data[i + 3] / 255;
        bytes[i] = Math.round(data[i + 2] * alpha);
        bytes[i + 1] = Math.round(data[i + 1] * alpha);
        bytes[i + 2] = Math.round(data[i] * alpha);
        bytes[i + 3] = data[i + 3];
      }
      return bytes;
    },
  };
}

export const webImageCodec: EditingImageCodec = {
  async createFromBuffer(bytes) {
    const source = await loadImage(bytes);
    const canvas = createCanvas(source.width, source.height);
    canvas.getContext('2d').drawImage(source, 0, 0);
    return image(canvas);
  },
  createFromBitmap(bytes, { width, height }) {
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(width, height);
    for (let i = 0; i < bytes.length; i += 4) {
      const scale = bytes[i + 3] ? 255 / bytes[i + 3] : 0;
      pixels.data[i] = Math.round(bytes[i + 2] * scale);
      pixels.data[i + 1] = Math.round(bytes[i + 1] * scale);
      pixels.data[i + 2] = Math.round(bytes[i] * scale);
      pixels.data[i + 3] = bytes[i + 3];
    }
    ctx.putImageData(pixels, 0, 0);
    return image(canvas);
  },
};
