// Шкала цен по правому краю скриншота: «высота → цена».
//
// Зачем: на графике есть цветные цифры, не относящиеся к сделке — объём
// («85,46K»), RSI («25,26»), метки индикаторов. По цвету их не отличить от
// Entry/Stop/Target, и если настоящий стоп не прочитался, за стоп принималась
// красная цифра RSI — после чего «поехало» и направление сделки.
//
// Ось цен даёт жёсткую проверку: у каждой плашки есть высота, и на этой высоте
// ось показывает конкретную цену. Плашка, чья цифра не совпадает со своей
// высотой, отбрасывается. RSI и объём отсекаются автоматически.
//
// Модуль намеренно «мягкий»: если ось прочитать не удалось (мало чисел или
// разброс большой), возвращается null и проверка не применяется — распознавание
// продолжает работать как раньше.
import { normalizePriceText } from './normalize.js';

// Высота полоски оси. Было 64 — в такой кусок попадали две соседние подписи
// («62,000» и «61,497»), OCR склеивал их в одно число, и шкала не строилась
// вообще (readPriceScale возвращал null на всех проверенных снапшотах).
// 34 px — примерно высота одной подписи.
const SLICE_H = 34;
const MAX_RESIDUAL = 0.03; // 3% — выброс при подгонке прямой
const MAX_DEVIATION = 0.05; // 5% — насколько цифра может расходиться с осью

/**
 * @param {{width:number,height:number,cropDataUrl:Function}} image
 * @param {import('tesseract.js').Worker} worker — воркер, настроенный на цифры
 * @param {Array<{y0:number,y1:number}>} bands — плашки, которые не трогаем
 * @returns {Promise<null|{a:number,b:number,points:number,residual:number}>}
 */
export async function readPriceScale(image, worker, bands) {
  const { width: w, height: h } = image;
  // 93% — начало колонки цен: подписи оси на реальных снапшотах занимают
  // примерно 93,5–100% ширины. При 95,5% первая цифра каждой подписи
  // срезалась, шкала не строилась (null), и проверка по высоте не работала.
  const x0 = Math.max(0, Math.floor(w * 0.93));
  const sliceW = w - x0;
  if (sliceW < 20) return null;

  const points = [];
  for (let y = 0; y + SLICE_H <= h; y += SLICE_H) {
    // Плашки рисуются поверх оси — их цифры не должны попасть в шкалу.
    if (bands.some((b) => y < b.y1 + 4 && y + SLICE_H > b.y0 - 4)) continue;

    const dataUrl = await image.cropDataUrl(x0, y, sliceW, SLICE_H, 3);
    const { data } = await worker.recognize(dataUrl);
    const text = String(data.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;

    // В полоске может оказаться подпись текущей цены с таймером («61,497 02:45:47»).
    // Берём первое похожее на цену число, а не весь текст целиком: склейка
    // «62,000 61,497» давала шестизначное число и ломала подгонку прямой.
    const token = text.split(' ')
      .find((t) => /^\d[\d.,]*$/.test(t) && (t.match(/\d/g) || []).length >= 4);
    if (!token) continue;

    const { value } = normalizePriceText(token, null);
    if (value == null || !(value > 0)) continue;
    points.push({ y: y + SLICE_H / 2, price: value });
  }

  const fit = fitLine(points);
  if (!fit) return null;
  // Разброс больше 1% — оси не доверяем, проверку не включаем.
  if (fit.residual > 0.01) return null;
  return fit;
}

function fitLine(points) {
  let pts = points.slice();
  let fit = leastSquares(pts);
  if (!fit) return null;

  // Один проход отбраковки выбросов: строки оси, где OCR склеил два числа.
  const kept = pts.filter((p) => Math.abs(p.price - (fit.a * p.y + fit.b)) / p.price < MAX_RESIDUAL);
  if (kept.length >= 3 && kept.length < pts.length) {
    const refit = leastSquares(kept);
    if (refit) fit = refit;
  }
  if (fit.points < 3) return null;

  const errors = pts
    .map((p) => Math.abs(p.price - (fit.a * p.y + fit.b)) / p.price)
    .sort((x, y) => x - y);
  const residual = errors[Math.floor(errors.length / 2)] ?? 1;
  return { a: fit.a, b: fit.b, points: pts.length, residual };
}

function leastSquares(pts) {
  if (pts.length < 2) return null;
  const n = pts.length;
  const sy = pts.reduce((s, p) => s + p.y, 0);
  const sp = pts.reduce((s, p) => s + p.price, 0);
  const syy = pts.reduce((s, p) => s + p.y * p.y, 0);
  const syp = pts.reduce((s, p) => s + p.y * p.price, 0);
  const den = n * syy - sy * sy;
  if (Math.abs(den) < 1e-9) return null;
  const a = (n * syp - sy * sp) / den;
  const b = (sp - a * sy) / n;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return { a, b, points: n };
}

/**
 * Отбрасывает кандидатов, чья цена не согласуется с их высотой по оси.
 * @returns {{kept: Array, dropped: Array}}
 */
export function filterByScale(candidates, scale) {
  if (!scale || !candidates.length) return { kept: candidates, dropped: [] };
  const kept = [];
  const dropped = [];
  for (const c of candidates) {
    const expected = scale.a * c.yCenter + scale.b;
    if (!(expected > 0)) { kept.push(c); continue; }
    const deviation = Math.abs(c.value - expected) / expected;
    if (deviation <= MAX_DEVIATION) kept.push(c);
    else dropped.push({ ...c, expected: Math.round(expected * 1000) / 1000, deviation });
  }
  return { kept, dropped };
}
