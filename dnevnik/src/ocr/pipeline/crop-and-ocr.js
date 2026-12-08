// Вырезать плашку, увеличить, прогнать через уже настроенный Tesseract-воркер
// (только цифры — см. index.js). Работает с любым адаптером изображения
// (Node/Jimp или браузер/Canvas), которому нужен только метод cropDataUrl.
//
// НАХОДКА С ТЕСТА НА INJ: плашка Target вырезалась ПОЛНОСТЬЮ и корректно
// («5,711» целиком видно на кропе), но при апскейле x5 Tesseract на этом
// конкретном кропе стабильно возвращал только «5» (во всех PSM-режимах,
// confidence 0 — верный признак, что дело не в качестве текста, а в
// недостаточном разрешении для сегментации символов). x8 чинит INJ, но
// портит другой скриншот (ETH Entry на x8/x9 теряет запятую-разделитель,
// хотя на x5/x6/x7 читает её верно) — x7 единственный апскейл, на котором
// одновременно верно читаются ОБА кропа на всех 5 тестовых скриншотах.
const UPSCALE = 7;

// Страховка: если на штатном x7 плашка не прочиталась (пустой текст или пара
// цифр), пробуем соседние масштабы и берём чтение, где цифр больше. На реальном
// снапшоте BTC цель на x7 возвращалась то «45548,0», то пустой строкой —
// единичное чтение нестабильно, повтор на другом масштабе это лечит.
//
// ВАЖНО ПРО ПУСТУЮ СТРОКУ: на снапшоте DOGE (плашка 0,05448) Tesseract на одной
// машине стабильно возвращал пустую строку на всех масштабах, и стоп пропадал
// целиком. Пустая строка — это не «нет текста», а провал сегментации, поэтому в
// конце списка есть попытки с белым полем вокруг вырезки: Tesseract нужно поле,
// чтобы отделить строку от края.
const FALLBACK_SCALES = [5, 9, 14];
const EXTRA_ATTEMPTS = [
  ...FALLBACK_SCALES.map((scale) => ({ scale })),
  { scale: UPSCALE, binarize: true },
  { scale: UPSCALE, binarize: true, pad: 6 },
  { scale: 10, binarize: true, pad: 6 },
  { scale: UPSCALE, pad: 6 },
];
const MIN_DIGITS = 3;

const digitCount = (s) => (String(s || '').match(/\d/g) || []).length;

async function readAt(image, worker, band, scale, opts = {}) {
  const w = band.x1 - band.x0, h = band.y1 - band.y0;
  const cropDataUrl = await image.cropDataUrl(band.x0, band.y0, w, h, scale, opts);
  const { data } = await worker.recognize(cropDataUrl);
  return { rawText: (data.text ?? '').trim(), ocrConfidence: data.confidence ?? 0, cropDataUrl, scale };
}

const hasSeparator = (t) => /[.,]/.test(String(t || ''));

/**
 * @param {{cropDataUrl:(x:number,y:number,w:number,h:number,scale:number,opts?:object)=>Promise<string>}} image
 * @param {import('tesseract.js').Worker} worker — уже с setParameters под цифры
 * @param {{x0:number,x1:number,y0:number,y1:number}} band
 */
export async function ocrBand(image, worker, band, opts = {}) {
  const matchesExpected = (t) => !opts.expectIntDigits || intDigitsOf(t) === opts.expectIntDigits;
  const good = (r) => digitCount(r.rawText) >= MIN_DIGITS && hasSeparator(r.rawText) && matchesExpected(r.rawText);

  const first = await readAt(image, worker, band, UPSCALE);
  // Хорошее чтение: цифры есть, разделитель на месте и (если знаем) столько же
  // разрядов до запятой, сколько у соседних плашек.
  if (good(first)) return { ...first, alternatives: [first] };

  // Либо цифр почти нет, либо потерялась запятая («465505» вместо «46550,5»).
  // Запятую додумывать нельзя — на мелких монетах от неё зависит порядок цены,
  // поэтому перечитываем плашку другими способами и предпочитаем чтение,
  // где разделитель сохранился.
  const reads = [first];
  for (const options of EXTRA_ATTEMPTS) {
    reads.push(await readAt(image, worker, band, options.scale, options));
    if (good(reads[reads.length - 1])) break;
  }

  // Если известно, сколько разрядов должно быть до запятой (по соседним
  // плашкам), сначала ищем чтение с этим числом: OCR иногда вставляет лишнюю
  // цифру («471350,7» вместо «47150,7»), и такое чтение нельзя оставлять.
  const expected = opts.expectIntDigits
    ? reads.filter((r) => hasSeparator(r.rawText) && intDigitsOf(r.rawText) === opts.expectIntDigits && digitCount(r.rawText) >= MIN_DIGITS)
    : [];

  const withSep = expected.length
    ? expected
    : reads.filter((r) => hasSeparator(r.rawText) && digitCount(r.rawText) >= MIN_DIGITS);
  const nonEmpty = reads.filter((r) => digitCount(r.rawText) > 0);
  const pool = withSep.length ? withSep : (nonEmpty.length ? nonEmpty : reads);
  const best = pool.reduce((b, r) => (digitCount(r.rawText) > digitCount(b.rawText) ? r : b), pool[0]);
  // alternatives нужны вызывающему коду: если выбранное чтение всё-таки не
  // сходится по числу разрядов, он возьмёт подходящее из этого же списка.
  return { ...best, alternatives: reads };
}

/** Сколько цифр стоит до десятичного разделителя («47150,7» → 5). */
export function intDigitsOf(text) {
  const m = String(text || '').trim().match(/^(\d+)[.,]\d+$/);
  return m ? m[1].length : null;
}
