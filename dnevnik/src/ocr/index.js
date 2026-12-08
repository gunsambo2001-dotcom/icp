// Публичная точка входа OCR-модуля.
//
// screenshot → OCR → draft (entry/stop/target/пара/направление/таймфрейм,
// каждое поле — с confidence и «сырыми» данными для проверки) → ДАЛЬШЕ
// решает вызывающий код: показать экран проверки ученику, дать
// поправить/подтвердить и только потом передать в обычную форму сделки
// (store.createTrade). Этот модуль сам никогда никуда не пишет и не решает,
// что сохранять — только распознаёт и оценивает уверенность.
import { createWorker } from 'tesseract.js';
import { detectFormat } from './detect-format.js';
import { findColorBands } from './pipeline/color-bands.js';
import { ocrBand, intDigitsOf } from './pipeline/crop-and-ocr.js';
import { normalizePriceText, formatPrice } from './pipeline/normalize.js';
import { parseHeader } from './pipeline/parse-header.js';
import { detectDecimalAnchor } from './pipeline/decimal-anchor.js';
import { buildMagnitudeReference, checkMagnitude } from './pipeline/magnitude-anchor.js';
import { joinThousandsSpaces } from './pipeline/join-thousands.js';
import { normalizePair } from './pipeline/normalize-pair.js';
import { detectDirection } from './pipeline/direction.js';
import { FIELD_BY_BUCKET } from './pipeline/classify-color.js';
import { readPriceScale, filterByScale } from './pipeline/price-scale.js';
import { findPositionBox } from './pipeline/position-box.js';
import { repairOneDigit } from './pipeline/geo-repair.js';
import { pickBestCandidate, crossFieldSanity, checkDirectionLevels, downgrade } from './result.js';

const DIGIT_WHITELIST = '0123456789.,-+%()';

// В браузере воркер, ядро и языковые данные берём со своего сайта (vendor/, eng.traineddata),
// а не с CDN jsDelivr — он у части провайдеров РФ заблокирован. В Node (тесты) — как раньше.
const IS_NODE = typeof process !== 'undefined' && !!process.versions?.node;
const BROWSER_WORKER_OPTIONS = IS_NODE ? undefined : {
  workerPath: new URL('../../vendor/tesseract/worker.min.js', import.meta.url).href,
  corePath: new URL('../../vendor/tesseract/', import.meta.url).href,
  langPath: new URL('../../', import.meta.url).href,
  gzip: false,
};

const newWorker = () => createWorker('eng', 1, BROWSER_WORKER_OPTIONS);

/**
 * Пороги профиля заданы в пикселях для конкретной ширины скриншота. Телефоны
 * дают то 573, то 1140 px по ширине, и при 1140 плашка входа высотой 54 px не
 * проходила фильтр «не выше 40» — вход и стоп пропадали целиком.
 * Пересчитываем высоты пропорционально; профили без referenceWidth не трогаем.
 */
function scaleProfileToWidth(profile, width) {
  const ref = profile.referenceWidth;
  if (!ref || !width) return profile;
  const k = width / ref;
  if (!Number.isFinite(k) || k <= 0 || Math.abs(k - 1) < 0.05) return profile;
  return {
    ...profile,
    normalHeightMin: Math.max(6, Math.round(profile.normalHeightMin * k)),
    normalHeightMax: Math.max(10, Math.round(profile.normalHeightMax * k)),
  };
}

/**
 * @param {{width:number, height:number, getPixel:Function, cropDataUrl:Function, fullDataUrl:Function}} image
 *        — см. adapters/node-image.js (тесты) или adapters/browser-image.js (приложение)
 */
export async function recognizeScreenshot(image) {
  const detected = detectFormat(image.width, image.height);
  const { formatConfident, scores } = detected;
  const profile = scaleProfileToWidth(detected.profile, image.width);

  // Полнотекстовый проход по всей картинке — используется и для заголовка
  // (пара/направление/таймфрейм), и как источник якоря количества знаков
  // после запятой (см. decimal-anchor.js), поэтому запускаем его первым,
  // до распознавания плашек Entry/Stop/Target.
  const headerWorker = await newWorker();
  const { data: headerData } = await headerWorker.recognize(await image.fullDataUrl());
  await headerWorker.terminate();
  // Склеиваем «79.000,0» / «79 000,0» обратно в «79000,0» — иначе разделитель
  // тысяч на глаз OCR путается то с точкой, то с пробелом, и якоря ниже видят
  // расходящееся число знаков после запятой там, где реально его нет.
  const fullText = joinThousandsSpaces(headerData.text);
  const header = parseHeader(fullText);
  const decimalAnchor = detectDecimalAnchor(fullText);
  const magnitudeRef = buildMagnitudeReference(fullText);

  const digitWorker = await newWorker();
  await digitWorker.setParameters({ tessedit_char_whitelist: DIGIT_WHITELIST, tessedit_pageseg_mode: '7' });

  const bands = findColorBands(image, profile);
  const candidatesByField = { entry: [], stop: [], target: [] };
  const debugBands = [];

  // 1) Читаем все плашки. Нормализуем позже: якорь десятичных знаков может
  // понадобиться вывести из самих плашек (см. ниже).
  const reads = [];
  for (const band of bands) {
    const field = FIELD_BY_BUCKET[band.bucket];
    const inRange = band.heightPx >= profile.normalHeightMin && band.heightPx <= profile.normalHeightMax;
    if (!field || !inRange) continue; // не наш бакет, шум или многострочный «текущая цена»

    const read = await ocrBand(image, digitWorker, band);
    reads.push({ band, field, rawText: read.rawText, ocrConfidence: read.ocrConfidence, cropDataUrl: read.cropDataUrl, alternatives: read.alternatives });
  }

  // 1b) Повтор для плашек, которые не прочитались с первого раза. Пустая строка
  // от Tesseract — это провал сегментации, а не «текста нет», и он зависит от
  // машины: на снапшоте DOGE стоп 0,05448 на одной машине читался, на другой
  // возвращал пустую строку, и вместо стопа подставлялся жёлтый RSI 31,03.
  // Ко второму кругу воркер уже прогрет, поэтому перечитываем один раз в конце.
  for (const r of reads) {
    if (r.rawText) continue;
    const retry = await ocrBand(image, digitWorker, r.band);
    if (retry.rawText) {
      r.rawText = retry.rawText;
      r.ocrConfidence = retry.ocrConfidence;
      r.cropDataUrl = retry.cropDataUrl;
    }
  }
  // 1c) Сверка числа разрядов до запятой. У всех цен одного графика оно
  // одинаковое, а OCR иногда вставляет лишнюю цифру: на BTC-мобильном вход
  // читался «471350,7» вместо «47150,7» (6 разрядов вместо 5), и в форму
  // уходила цена в 10 раз больше. Если чтение выбивается из общего числа,
  // берём подходящее из того же прогона этой плашки.
  const freq = new Map();
  for (const r of reads) {
    const n = intDigitsOf(r.rawText);
    if (n != null) freq.set(n, (freq.get(n) || 0) + 1);
  }
  let modalDigits = null;
  let modalCount = 0;
  for (const [n, c] of freq) if (c > modalCount) { modalDigits = n; modalCount = c; }

  if (modalDigits != null && modalCount >= 2) {
    for (const r of reads) {
      if (!r.rawText) continue;
      const n = intDigitsOf(r.rawText);
      if (n == null || n === modalDigits) continue;
      const alt = (r.alternatives || []).find((a) => intDigitsOf(a.rawText) === modalDigits);
      if (alt) {
        r.rawText = alt.rawText;
        r.ocrConfidence = alt.ocrConfidence;
        r.cropDataUrl = alt.cropDataUrl;
        continue;
      }
      // Среди уже сделанных чтений подходящего нет — перечитываем плашку с
      // подсказкой «до запятой должно быть столько-то разрядов»: список
      // попыток станет полным и, если есть верное чтение, оно выберется.
      const retry = await ocrBand(image, digitWorker, r.band, { expectIntDigits: modalDigits });
      if (intDigitsOf(retry.rawText) === modalDigits) {
        r.rawText = retry.rawText;
        r.ocrConfidence = retry.ocrConfidence;
        r.cropDataUrl = retry.cropDataUrl;
      }
    }
  }

  // Если на всём скриншоте не нашлось ни одного числа с разделителем (якорь
  // не определился), берём количество знаков после запятой из самих плашек:
  // на одном графике у всех цен оно одинаковое. Без этого «465505» оставалось
  // нераспознанным, и цель молча пропадала.
  const decimalDigits = decimalAnchor.decimalDigits ?? inferDecimalDigits(reads.map((r) => r.rawText));

  const parsedReads = reads.map((r) => ({ r, norm: r.rawText ? normalizePriceText(r.rawText, decimalDigits) : null }));
  // Знак десятичного разделителя один на весь график (локаль TradingView). Нужен
  // для показа: число 27395 само по себе не говорит, писать «27 395,00» или
  // «27,395.00», а в форме это выглядит как «OCR потерял запятую».
  const chartDecimalChar = parsedReads.map((p) => p.norm?.decimalChar).find(Boolean) ?? ',';

  const allCandidates = [];
  for (const { r, norm } of parsedReads) {
    debugBands.push({ ...r.band, field: r.field, rawText: r.rawText, ocrConfidence: r.ocrConfidence, cropDataUrl: r.cropDataUrl, value: norm?.value ?? null, display: norm ? formatPrice(norm.value, norm.decimals, norm.decimalChar ?? chartDecimalChar) : null });
    if (!norm || norm.value == null) continue;

    const { value, guessedSeparator, hadStrayChars, cleanText } = norm;
    const candidate = {
      value, rawText: r.rawText, ocrConfidence: r.ocrConfidence, guessedSeparator, hadStrayChars,
      decimals: norm.decimals, decimalChar: norm.decimalChar ?? chartDecimalChar,
      digitCount: (cleanText.match(/\d/g) || []).length,
      heightPx: r.band.heightPx, yCenter: (r.band.y0 + r.band.y1) / 2, cropDataUrl: r.cropDataUrl,
      field: r.field,
    };
    allCandidates.push(candidate);
    candidatesByField[r.field].push(candidate);
  }

  // Проверка по шкале цен: плашка, чья цифра не совпадает с ценой на своей
  // высоте, — чужой элемент (объём, RSI, метка индикатора). Если ось прочитать
  // не удалось, проверка не применяется и всё работает как раньше.
  const priceScale = await readPriceScale(image, digitWorker, bands);
  const droppedByScale = [];
  if (priceScale) {
    for (const key of Object.keys(candidatesByField)) {
      const { kept, dropped } = filterByScale(candidatesByField[key], priceScale);
      // Шкала построена по приблизительной оси (на разных машинах её удаётся
      // прочитать то точнее, то грубее). Одного этого не хватает, чтобы оставить
      // поле пустым: если отсев убрал ВСЕ кандидаты, но лучший из них расходится
      // с осью не катастрофически, оставляем его с пометкой «проверьте».
      // Иначе на одном браузере стоп находится, а на другом то же самое поле
      // оказывается «не найдено» — ровно так и случилось на снапшоте DOGE.
      if (!kept.length && dropped.length) {
        const best = [...dropped].sort((a, b) => (a.deviation ?? 1) - (b.deviation ?? 1))[0];
        if ((best.deviation ?? 1) <= 0.15) {
          kept.push({ ...best, scaleUncertain: true });
          dropped.splice(dropped.indexOf(best), 1);
        }
      }
      candidatesByField[key] = kept;
      for (const d of dropped) droppedByScale.push({ field: key, value: d.value, rawText: d.rawText, expected: d.expected });
    }
  }

  await digitWorker.terminate();

  // Геометрия самого инструмента: залитые убыточная и прибыльная зоны дают
  // точные уровни входа (граница зон), стопа и цели (дальние края). Это
  // главнее цвета и близости к входу: нарисованная вручную линия внутри бокса
  // тоже имеет подпись с ценой и раньше принималась за тейк — ровно так
  // случилось на DOGE (0,04666 вместо 0,04210) и Pumpfun (0,002531 вместо
  // 0,002943).
  const positionBox = findPositionBox(image);

  // Если инструмент найден — плашки вне его вертикальных границ к сделке не
  // относятся: подписи оси, текущая цена, объёмы/RSI в нижней панели. Держим
  // только то, что стоит рядом с зонами инструмента, иначе в таблице и в
  // выборе уровней появляется мусор (на мобильном DOGE за цель принималось
  // «2969» из панели объёма).
  if (positionBox) {
    const lo = positionBox.topY - 24;
    const hi = positionBox.bottomY + 24;
    const inside = (y) => y >= lo && y <= hi;
    for (let i = debugBands.length - 1; i >= 0; i--) {
      const mid = (debugBands[i].y0 + debugBands[i].y1) / 2;
      if (!inside(mid)) debugBands.splice(i, 1);
    }
    for (const key of Object.keys(candidatesByField)) {
      candidatesByField[key] = candidatesByField[key].filter((c) => inside(c.yCenter));
    }
    const kept = allCandidates.filter((c) => inside(c.yCenter));
    allCandidates.splice(0, allCandidates.length, ...kept);
  }

  // Первая цель: ближайшая к входу ПРИБЫЛЬНАЯ плашка, не совпадающая с краем
  // бокса. На реальных графиках внутри прибыльной зоны часто нарисована линия
  // (0,002531 на Pumpfun, 0,04666 на DOGE, 47 473,9 на BTC-мобильном) — это
  // первая цель, а край бокса — финальный тейк. Нужны обе: раньше брали только
  // одну и выходило либо «тейк не видит», либо «цели нет».
  let firstTargetC = null;
  if (positionBox) {
    // ВХОД — всегда СЕРАЯ плашка. Это подтверждено на всех проверенных
    // графиках (BTC/ETH/SOL/DOGE, desktop и mobile): серая подпись стоит на
    // линии входа. Привязка входа к границе заливки ошибалась, когда граница
    // детектировалась со сдвигом: на BTC-мобильном за вход принималась зелёная
    // 47 473,9, хотя это ПЕРВАЯ ЦЕЛЬ, а вход — серая 47 150,7.
    const nearestIn = (list, y, exclude = []) => list
      .filter((c) => !exclude.includes(c))
      .sort((a, b) => Math.abs(a.yCenter - y) - Math.abs(b.yCenter - y))[0] ?? null;

    let cEntry = nearestIn(candidatesByField.entry, positionBox.boundaryY)
      ?? nearestIn(allCandidates, positionBox.boundaryY);
    let cStop = nearestIn(candidatesByField.stop, positionBox.lossEdgeY);
    let cTarget = nearestIn(candidatesByField.target, positionBox.profitEdgeY, [cEntry, cStop]);
    if (cEntry && cStop && cTarget) {
      // Проверка правдоподобия БЕЗ подгонки значений. Попытка «вычислить»
      // ошибочно прочитанный уровень по геометрии оказалась хуже исходной
      // ошибки: на SOL она подтягивала вход под ошибочный стоп (86,409 вместо
      // 59,187). Поэтому неверное значение просто не подставляем — пусть
      // ученик введёт его руками, это безопаснее кривой цены в дневнике.
      // Точечная починка ошибочного знака по геометрии. Цена линейна по высоте,
      // поэтому каждый уровень предсказывается по двум другим и краям зон.
      // Если замена или вставка ОДНОЙ цифры делает чтение в разы точнее —
      // принимаем именно её: на SOL «98,212» при предсказании 58 086 даёт
      // «58,212», «08,327» при 58 324 — «58,327». Это не подгонка всего
      // уровня (она ошибалась), а исправление одного знака.
      const edgeY = {
        entry: positionBox.boundaryY,
        stop: positionBox.lossEdgeY,
        target: positionBox.profitEdgeY,
      };
      const byKey = { entry: cEntry, stop: cStop, target: cTarget };
      const predict = (key) => {
        const [aKey, bKey] = ['entry', 'stop', 'target'].filter((k) => k !== key);
        const a = { y: edgeY[aKey], v: byKey[aKey].value };
        const b = { y: edgeY[bKey], v: byKey[bKey].value };
        if (!(a.v > 0) || !(b.v > 0) || a.y === b.y) return null;
        const v = a.v + ((b.v - a.v) / (b.y - a.y)) * (edgeY[key] - a.y);
        return v > 0 ? v : null;
      };

      const predictions = {};
      for (const key of ['entry', 'stop', 'target']) predictions[key] = predict(key);

      // Порядок уровней по направлению инструмента: у шорта стоп выше входа,
      // вход выше цели (у лонга наоборот). Без этой проверки ошибочный тейк
      // 98,212 «тянул» за собой вход: предсказание для него считалось по паре
      // (стоп, битый тейк) и давало 69,321 вместо 60,321.
      const ordered = (v) => (positionBox.direction === 'long'
        ? v.stop < v.entry && v.entry < v.target
        : v.stop > v.entry && v.entry > v.target);

      const baseValues = { entry: cEntry.value, stop: cStop.value, target: cTarget.value };
      const options = [];
      for (const key of ['entry', 'stop', 'target']) {
        const c = byKey[key];
        if (!c || c.value == null || predictions[key] == null) continue;
        const fixed = repairOneDigit(c, predictions[key]);
        if (!fixed) continue;
        const attempt = { ...baseValues, [key]: fixed.value };
        if (!ordered(attempt)) continue;
        options.push({ key, fixed, attempt });
      }

      // Применяем только если правка ровно одна — иначе не знаем, кто виноват.
      if (options.length === 1) {
        const { key, fixed } = options[0];
        byKey[key] = { ...byKey[key], value: fixed.value, rawText: fixed.text, geoFixed: true };
      }

      cEntry = byKey.entry;
      cStop = byKey.stop;
      cTarget = byKey.target;

      const checkAgainstEntry = (c, limit) => {
        if (!c || c.value == null) return c;
        const dev = Math.abs(c.value - cEntry.value) / cEntry.value;
        if (!(dev > 0) || dev <= limit) return c;
        return {
          ...c,
          value: null,
          notes: [
            ...(c.notes || []),
            `прочитано «${String(c.value)}», но это ${Math.round(dev * 100)}% от входа — похоже на ошибку чтения, введите вручную`,
          ],
        };
      };

      cStop = checkAgainstEntry(cStop, 0.5);
      cTarget = checkAgainstEntry(cTarget, 2);

      candidatesByField.entry = [cEntry];
      candidatesByField.stop = [cStop];
      candidatesByField.target = [cTarget];
      // Ищем первую цель среди плашек-целей, лежащих между входом и финальным
      // тейком (сторона зависит от направления). Если тейк отброшен — только
      // первая цель, она по-прежнему нужна.
      const between = allCandidates.filter((c) => {
        if (c.field !== 'target') return false;
        if (cTarget && cTarget.value != null && Math.abs(cTarget.yCenter - c.yCenter) < 1) return false;
        if (positionBox.direction === 'long') {
          return c.yCenter < cEntry.yCenter && (!cTarget || cTarget.value == null || c.yCenter > cTarget.yCenter);
        }
        return c.yCenter > cEntry.yCenter && (!cTarget || cTarget.value == null || c.yCenter < cTarget.yCenter);
      });
      firstTargetC = between.sort(
        (a, b) => Math.abs(a.yCenter - cEntry.yCenter) - Math.abs(b.yCenter - cEntry.yCenter),
      )[0] ?? null;
    }
  }

  // Entry обычно однозначнее (серый бакет реже встречается где-то ещё на
  // скриншоте случайно) — резолвим его первым, а Stop/Target при выборе
  // среди дублей-кандидатов дополнительно тянет к тому, что рядом по
  // вертикали с Entry: настоящие Entry/Stop/Target всегда стоят кучно, в
  // отличие от случайной одноцветной плашки в другом месте скриншота
  // (напр. отдельный «диапазон дня» вверху мобильного экрана).
  let entryC = pickBestCandidate(candidatesByField.entry, profile);
  let stopC = pickBestCandidate(candidatesByField.stop, profile, { nearY: entryC?.yCenter });
  let targetC = pickBestCandidate(candidatesByField.target, profile, { nearY: entryC?.yCenter });

  // Если инструмент не распознан (бокса нет), финальный тейк — САМАЯ ДАЛЬНЯЯ
  // прибыльная плашка, а ближняя — первая цель. Иначе за тейк принималась
  // ближайшая к входу, а это часто текущая цена: на WZXfj3f0 плашка 0,002340
  // (текущая цена, причём НИЖЕ входа) выигрывала у настоящего тейка 0,002498.
  if (!positionBox && entryC && candidatesByField.target.length > 1) {
    const dir = stopC && stopC.value != null
      ? (stopC.value < entryC.value ? 'long' : 'short')
      : (stopC && stopC.yCenter > entryC.yCenter ? 'long' : 'short');
    const profitSide = candidatesByField.target
      .filter((c) => (dir === 'long' ? c.yCenter < entryC.yCenter : c.yCenter > entryC.yCenter))
      .sort((a, b) => Math.abs(b.yCenter - entryC.yCenter) - Math.abs(a.yCenter - entryC.yCenter));
    if (profitSide.length) {
      targetC = pickBestCandidate([profitSide[0]], profile);
      firstTargetC = profitSide[1] ? pickBestCandidate([profitSide[1]], profile) : null;
    }
  }

  const sanity = crossFieldSanity(entryC?.value ?? null, stopC?.value ?? null, targetC?.value ?? null);
  [entryC, stopC, targetC] = [entryC, stopC, targetC].map((c) => applySanity(c, sanity));

  // Правдоподобие величины — независимая проверка «похоже ли число на цену
  // с этого скриншота», ловит именно тот класс ошибок, который OCR выдаёт
  // «чисто» (см. magnitude-anchor.js — разбор на реальном ETH-скриншоте,
  // где Tesseract уверенно прочитал не тот символ и в Entry, и в Target).
  entryC = applyFlag(entryC, checkMagnitude(entryC?.value, magnitudeRef));
  stopC = applyFlag(stopC, checkMagnitude(stopC?.value, magnitudeRef));
  targetC = applyFlag(targetC, checkMagnitude(targetC?.value, magnitudeRef));

  // Направление по геометрии (см. direction.js) — считаем один раз здесь,
  // чтобы дополнительно проверить, что Stop/Target лежат с той стороны от
  // Entry, которая соответствует Long/Short. Несоответствие может означать
  // ошибку и в цене, и в направлении — помечаем обе стороны, а не
  // подставляем «более вероятный» вариант.
  const directionValue = detectDirection(entryC?.yCenter, stopC?.yCenter);
  const levels = checkDirectionLevels(entryC?.value, stopC?.value, targetC?.value, directionValue);
  const directionNotes = [];
  if (!levels.stopOk) {
    stopC = applyFlag(stopC, `Stop расположен не с той стороны от Entry для направления «${directionValue}»`);
    directionNotes.push('Stop расположен не с той стороны от Entry для этого направления');
  }
  if (!levels.targetOk) {
    targetC = applyFlag(targetC, `Target расположен не с той стороны от Entry для направления «${directionValue}»`);
    directionNotes.push('Target расположен не с той стороны от Entry для этого направления');
  }

  [entryC, stopC, targetC] = [entryC, stopC, targetC].map((c) => capIfFormatUnsure(c, formatConfident));

  return {
    format: profile.name,
    formatConfident,
    formatScores: scores,
    entry: toField(entryC),
    stop: toField(stopC),
    target: toField(targetC),
    // Первая цель (ближняя линия внутри прибыльной зоны), если она нарисована.
    // target — финальный тейк по краю инструмента.
    target1: toField(firstTargetC),
    pair: pairField(header.pair),
    direction: directionField(entryC, stopC, directionNotes),
    timeframe: headerField(header.timeframe),
    crossFieldSanity: sanity,
    debug: { bandsFound: debugBands, decimalAnchor, decimalDigits, magnitudeRef, priceScale, droppedByScale, positionBox },
  };
}

/**
 * Сколько знаков после запятой у цен на этой картинке — по самим плашкам:
 * берём самое частое дробное окончание. Нужно, когда общий якорь по тексту
 * скриншота не определился (тогда «465505» не разбиралось и цель пропадала).
 */
function inferDecimalDigits(texts) {
  const counts = new Map();
  for (const t of texts) {
    const m = String(t || '').trim().match(/[.,](\d+)$/);
    if (!m) continue;
    const n = m[1].length;
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  let best = null, bestCount = 0;
  for (const [n, c] of counts) if (c > bestCount) { best = n; bestCount = c; }
  return best;
}

function applyFlag(candidate, reason) {
  if (!candidate || !reason) return candidate;
  return { ...candidate, confidence: downgrade(candidate.confidence), notes: [...candidate.notes, reason] };
}

function applySanity(candidate, sanity) {
  if (!candidate || sanity.ok) return candidate;
  return { ...candidate, confidence: candidate.confidence === 'high' ? 'medium' : 'low', notes: [...candidate.notes, sanity.reason] };
}

function capIfFormatUnsure(candidate, formatConfident) {
  if (!candidate || formatConfident || candidate.confidence !== 'high') return candidate;
  return { ...candidate, confidence: 'medium', notes: [...candidate.notes, 'формат скриншота (desktop/mobile) определён неуверенно'] };
}

function toField(c) {
  if (!c) return null;
  return {
    value: c.value,
    // Готовая строка для показа: «27 395,00» вместо «27395». Число (value)
    // остаётся числом и уходит в расчёты, display — только для глаз.
    display: formatPrice(c.value, c.decimals, c.decimalChar),
    raw: c.rawText,
    confidence: c.confidence,
    notes: c.notes,
    cropDataUrl: c.cropDataUrl,
  };
}

function headerField(match) {
  if (!match) return null;
  return { value: match.value, raw: match.found, confidence: 'medium', notes: ['получено из текста всего скриншота, без перекрёстной проверки'] };
}

// Пара: parseHeader отдаёт только сырые base/quote — что с ними делать
// (приводить к BTCUSDT и т.п.) решает normalize-pair.js. Если инструмент не
// распознан этим слоем (пока поддержана только крипта) — поле остаётся
// пустым, а не показывает сырой неприведённый текст как есть.
function pairField(rawMatch) {
  if (!rawMatch) return null;
  const normalized = normalizePair(rawMatch);
  if (!normalized) return null;
  return {
    value: normalized.value,
    raw: rawMatch.found,
    confidence: 'medium',
    notes: [`получено из текста всего скриншота, без перекрёстной проверки; приведено к внутреннему формату из «${rawMatch.found}»`],
  };
}

const CONFIDENCE_RANK = { high: 2, medium: 1, low: 0 };
function weakerConfidence(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return CONFIDENCE_RANK[a] <= CONFIDENCE_RANK[b] ? a : b;
}

// Направление — по геометрии уже найденных плашек Entry/Stop (см.
// direction.js), НЕ по тексту. Уверенность наследуется от более слабого из
// двух кандидатов: правильность направления зависит от того, что обе
// плашки распознаны верно.
function directionField(entryC, stopC, extraNotes = []) {
  const value = detectDirection(entryC?.yCenter, stopC?.yCenter);
  if (!value) return null;
  let confidence = weakerConfidence(entryC?.confidence, stopC?.confidence) ?? 'low';
  const notes = ['определено по взаимному расположению плашек Stop/Entry на экране, а не по тексту'];
  if (extraNotes.length) {
    confidence = downgrade(confidence);
    notes.push(...extraNotes);
  }
  return { value, raw: null, confidence, notes };
}
