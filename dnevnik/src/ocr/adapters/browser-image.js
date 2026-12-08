// Адаптер изображения для браузера (реальный экран загрузки скриншота в
// приложении). Тот же интерфейс, что у adapters/node-image.js — pipeline/*
// работает одинаково в обеих средах.
// Приведение вырезки к «чёрные цифры на белом» — так Tesseract читает надёжнее
// всего. Цифры на плашках TradingView белые, сама плашка цветная, вокруг неё
// тёмный фон оси картинки: три уровня яркости. Порог по среднему разделял фон и
// плашку (текст терялся), поэтому порог считается методом Оцу — он ложится
// между плашкой и цифрами.
function otsuThreshold(lum, n) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[lum[i]]++;
  let total = n, sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, best = -1, thr = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

function binarizeCanvas(ctx, width, height) {
  const img = ctx.getImageData(0, 0, width, height);
  const d = img.data;
  const n = width * height;
  const lum = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    lum[i] = (d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114) | 0;
  }
  const thr = otsuThreshold(lum, n);
  let bright = 0;
  for (let i = 0; i < n; i++) if (lum[i] > thr) bright++;
  const textIsBright = bright <= n - bright; // цифры занимают меньшинство площади
  for (let i = 0; i < n; i++) {
    const isBright = lum[i] > thr;
    const isText = textIsBright ? isBright : !isBright;
    d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = isText ? 0 : 255;
    d[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

/** @param {HTMLImageElement} imgEl — уже загруженный (onload/decode прошёл) */
export function loadBrowserImage(imgEl) {
  const width = imgEl.naturalWidth, height = imgEl.naturalHeight;
  const full = document.createElement('canvas');
  full.width = width; full.height = height;
  const fullCtx = full.getContext('2d');
  fullCtx.drawImage(imgEl, 0, 0);
  const pixels = fullCtx.getImageData(0, 0, width, height).data;

  return {
    width,
    height,
    getPixel(x, y) {
      const idx = (y * width + x) * 4;
      return [pixels[idx], pixels[idx + 1], pixels[idx + 2]];
    },
    async cropDataUrl(x, y, w, h, scale = 5, opts = {}) {
      // opts.pad — белое поле вокруг вырезки (в исходных пикселях). Tesseract
      // на плашке, прижатой к краю картинки, склонен возвращать пустую строку:
      // ему нужно «поле» вокруг текста, чтобы сегментировать строку.
      const pad = Math.round((opts.pad || 0) * scale);
      const c = document.createElement('canvas');
      c.width = w * scale + pad * 2;
      c.height = h * scale + pad * 2;
      const ctx = c.getContext('2d');
      if (pad) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, c.width, c.height);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(imgEl, x, y, w, h, pad, pad, w * scale, h * scale);
      if (opts.binarize) binarizeCanvas(ctx, c.width, c.height);
      return c.toDataURL('image/png');
    },
    async fullDataUrl() {
      return full.toDataURL('image/png');
    },
  };
}
