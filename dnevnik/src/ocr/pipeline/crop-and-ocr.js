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
  // Порядок важен: сначала намеренно разные способы чтения (масштаб, режим
  // сегментации), чтобы голосование получило независимые мнения, а не шесть
  // вариантов одного и того же чтения.
  { scale: 3 },
  { scale: 7, psm: 13 },
  { scale: 9 },
  { scale: 7, binarize: true },
  { scale: 7, psm: 8 },
  { scale: 5 },
  { scale: 4 },
  { scale: UPSCALE, binarize: true, pad: 6 },
  { scale: 10, binarize: true, pad: 6 },
  { scale: UPSCALE, pad: 6 },
  { scale: 3, pad: 6 },
  { scale: 14 },
];
const MIN_DIGITS = 3;
const MAX_READS = 6;

const digitCount = (s) => (String(s || '').match(/\d/g) || []).length;

async function readAt(image, worker, band, scale, opts = {}) {
  const w = band.x1 - band.x0, h = band.y1 - band.y0;
  const cropDataUrl = await image.cropDataUrl(band.x0, band.y0, w, h, scale, opts);
  // Разные режимы сегментации ошибаются по-разному — это и используем в
  // голосовании. PSM задаём перед каждым чтением, чтобы не тянулся прошлый.
  await worker.setParameters({ tessedit_pageseg_mode: String(opts.psm || 7) });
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

  // Читаем плашку НЕСКОЛЬКО раз разными способами и совмещаем чтения по
  // большинству. Единичное чтение нестабильно: на разных машинах одна и та же
  // вырезка читается то «47150,7», то «47130,7», то «471350,7» — при этом
  // остальные чтения обычно верные, и большинство их перевешивает.
  const first = await readAt(image, worker, band, UPSCALE);
  const reads = [first];
  for (const options of EXTRA_ATTEMPTS) {
    if (reads.length >= MAX_READS) break;
    reads.push(await readAt(image, worker, band, options.scale, options));
  }

  const voted = voteReads(reads);
  // Если подсказано ожидаемое число разрядов, а согласованное чтение ему не
  // отвечает — дочитываем оставшиеся варианты и голосуем по ним.
  if (voted && opts.expectIntDigits && intDigitsOf(voted.text) !== opts.expectIntDigits) {
    for (const options of EXTRA_ATTEMPTS) {
      reads.push(await readAt(image, worker, band, options.scale, options));
    }
  }

  const consensus = voteReads(reads);
  const expected = opts.expectIntDigits
    ? reads.filter((r) => hasSeparator(r.rawText) && intDigitsOf(r.rawText) === opts.expectIntDigits && digitCount(r.rawText) >= MIN_DIGITS)
    : [];

  const withSep = expected.length
    ? expected
    : reads.filter((r) => hasSeparator(r.rawText) && digitCount(r.rawText) >= MIN_DIGITS);
  const nonEmpty = reads.filter((r) => digitCount(r.rawText) > 0);
  const pool = withSep.length ? withSep : (nonEmpty.length ? nonEmpty : reads);
  const best = pool.reduce((b, r) => (digitCount(r.rawText) > digitCount(b.rawText) ? r : b), pool[0]);

  // Голосование важнее одиночного чтения, но только если за него есть минимум
  // три чтения и он не противоречит известному числу разрядов.
  if (consensus && consensus.support >= 2 && consensus.total >= 3
      && hasSeparator(consensus.text) && digitCount(consensus.text) >= MIN_DIGITS
      && matchesExpected(consensus.text)) {
    const rep = reads.find((r) => r.rawText.replace(/\s+/g, '') === consensus.text) || best;
    return { ...rep, rawText: consensus.text, ocrConfidence: rep.ocrConfidence, alternatives: reads, voted: consensus.total };
  }

  return { ...best, alternatives: reads };
}

/**
 * Посимвольное голосование по чтениям одной плашки.
 * Берём самую многочисленную группу чтений одинаковой длины и в каждой позиции
 * выбираем самый частый символ. Для «47150,7» против «47130,7» это даёт
 * верную цифру, если верных чтений больше.
 */
export function voteReads(reads) {
  const groups = new Map();
  for (const r of reads) {
    const t = String(r.rawText || '').replace(/\s+/g, '');
    if (!t) continue;
    if (!groups.has(t.length)) groups.set(t.length, []);
    groups.get(t.length).push(t);
  }

  let chosen = null;
  for (const [len, list] of groups) {
    if (!chosen || list.length > chosen.list.length) chosen = { len, list };
  }
  if (!chosen || chosen.list.length < 2) return null;

  const chars = [];
  for (let i = 0; i < chosen.len; i++) {
    const counts = new Map();
    for (const t of chosen.list) counts.set(t[i], (counts.get(t[i]) || 0) + 1);
    const [ch, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    chars.push({ ch, n });
  }
  return {
    text: chars.map((c) => c.ch).join(''),
    support: Math.min(...chars.map((c) => c.n)),
    total: chosen.list.length,
  };
}

/** Сколько цифр стоит до десятичного разделителя («47150,7» → 5). */
export function intDigitsOf(text) {
  const m = String(text || '').trim().match(/^(\d+)[.,]\d+$/);
  return m ? m[1].length : null;
}
