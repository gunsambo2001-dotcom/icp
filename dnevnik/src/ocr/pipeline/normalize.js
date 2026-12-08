// Сырой текст OCR одной плашки → число + метаданные о том, насколько пришлось
// «догадываться». Метаданные идут в оценку confidence (result.js) — не
// зашиты в fixed high/medium/low здесь, чтобы уверенность считалась по
// реальным признакам, а не подгонялась под конкретные тестовые скриншоты.
//
// НАХОДКА С ТЕСТОВ: OCR иногда теряет запятую-разделитель («771512» вместо
// «77151,2» или, у INJ, «5901» вместо «5,901»). Раньше здесь была эвристика
// «достраиваем запятую перед последней цифрой» — она молча ломала цену для
// любой пары, где после запятой не ровно один знак (INJ — 3 знака, мелкие
// монеты — до 7, см. profiles/mobile.js). Слепых предположений больше нет:
// разделитель восстанавливается ТОЛЬКО когда известно количество знаков
// после запятой на этом скриншоте (см. decimal-anchor.js) — иначе значение
// не распознаётся (value: null) и требует ручного ввода, а не выдаёт
// правдоподобное, но случайное число.
//
// ВАЖНО ПРО РАСКЛАДКУ: TradingView рисует разделители по локали. В русской это
// «43 879,0», в английской — «43,879.0», где запятая разделяет тысячи. Поэтому
// десятичный разделитель — всегда ПОСЛЕДНИЙ, а остальные выбрасываются.
export function normalizePriceText(raw, decimalDigits = null) {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { value: null, guessedSeparator: false, hadStrayChars: false, cleanText: '', decimals: null, decimalChar: null };
  }

  // Запас вырезки может зацепить точку/запятую слева от числа (плашка соседнего
  // элемента). Ведущий разделитель — не часть числа: «. 1550» → «1550», иначе
  // значение становилось 0,155 вместо 15,5.
  const cleaned = trimmed.replace(/[^\d.,]/g, '').replace(/^[.,]+/, '');
  const hadStrayChars = cleaned.length !== trimmed.length;

  // Чистые цифры без разделителя — ставим его только по якорю, а не гадаем.
  if (/^\d+$/.test(cleaned)) {
    if (cleaned.length < 3 || decimalDigits == null || decimalDigits >= cleaned.length) {
      return { value: null, guessedSeparator: false, hadStrayChars, cleanText: cleaned, decimals: null, decimalChar: null };
    }
    const numeric = `${cleaned.slice(0, -decimalDigits)}.${cleaned.slice(-decimalDigits)}`;
    // decimalChar: null — знак разделителя в самой плашке не встречался, его
    // берём из других плашек этого графика (см. index.js) или из локали по умолчанию.
    return { value: Number(numeric), guessedSeparator: true, hadStrayChars, cleanText: cleaned, decimals: decimalDigits, decimalChar: null };
  }

  // Разделитель есть. Десятичный — последний; остальные считаем тысячными.
  const parsed = parseWithSeparators(cleaned, decimalDigits);
  return {
    value: parsed?.value ?? null,
    guessedSeparator: false,
    hadStrayChars,
    cleanText: cleaned,
    // Сколько знаков было после разделителя и каким знаком он записан. Нужно
    // ТОЛЬКО для показа значения человеку: «27395» вместо «27 395,00» читается
    // как «OCR потерял запятую», хотя число верное.
    decimals: parsed?.decimals ?? null,
    decimalChar: parsed?.decimalChar ?? null,
  };
}

/**
 * Число → строка в том виде, в каком оно нарисовано на графике:
 * «27 395,00» для запятой и «27,395.00» для точки. Без этого значение в форме
 * выглядит так, будто разделитель потерян.
 *
 * @param {number|null} value
 * @param {number|null} decimals — знаков после запятой, как прочитано
 * @param {','|'.'|null} decimalChar — какой разделитель был в плашке
 */
export function formatPrice(value, decimals = null, decimalChar = null) {
  if (value == null || !Number.isFinite(value)) return null;
  const d = Math.min(Math.max(Number.isInteger(decimals) ? decimals : 0, 0), 10);
  const locale = decimalChar === '.' ? 'en-US' : 'ru-RU';
  try {
    return new Intl.NumberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d }).format(value);
  } catch {
    return String(value);
  }
}

/**
 * «46550,5» / «46550.5» / «43,879.0» → число.
 * Если известна точность (сколько знаков после запятой на этом графике),
 * ищем разделитель, после которого ровно столько цифр — это надёжнее, чем
 * просто брать последний (в «5,711» и «43,879.0» правила разные).
 */
function parseWithSeparators(cleaned, decimalDigits) {
  const isSep = (c) => c === '.' || c === ',';

  if (decimalDigits != null) {
    for (let i = cleaned.length - 1; i >= 0; i--) {
      if (!isSep(cleaned[i])) continue;
      const tail = cleaned.slice(i + 1);
      if (tail.length !== decimalDigits || !/^\d+$/.test(tail)) continue;
      const head = cleaned.slice(0, i).replace(/[.,]/g, '');
      if (head && !/^\d+$/.test(head)) continue;
      return { value: Number(`${head || '0'}.${tail}`), decimals: tail.length, decimalChar: cleaned[i] };
    }
  }

  // Точность неизвестна — считаем десятичным последний разделитель.
  const m = cleaned.match(/^(.*)([.,])(\d+)$/);
  if (!m) return null;
  const head = m[1].replace(/[.,]/g, '');
  if (!/^\d*$/.test(head)) return null;
  return { value: Number(`${head || '0'}.${m[3]}`), decimals: m[3].length, decimalChar: m[2] };
}
