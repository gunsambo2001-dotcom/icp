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
    return { value: null, guessedSeparator: false, hadStrayChars: false, cleanText: '' };
  }

  const cleaned = trimmed.replace(/[^\d.,]/g, '');
  const hadStrayChars = cleaned.length !== trimmed.length;

  // Чистые цифры без разделителя — ставим его только по якорю, а не гадаем.
  if (/^\d+$/.test(cleaned)) {
    if (cleaned.length < 3 || decimalDigits == null || decimalDigits >= cleaned.length) {
      return { value: null, guessedSeparator: false, hadStrayChars, cleanText: cleaned };
    }
    const numeric = `${cleaned.slice(0, -decimalDigits)}.${cleaned.slice(-decimalDigits)}`;
    return { value: Number(numeric), guessedSeparator: true, hadStrayChars, cleanText: cleaned };
  }

  // Разделитель есть. Десятичный — последний; остальные считаем тысячными.
  const numeric = parseWithSeparators(cleaned, decimalDigits);
  return {
    value: numeric,
    guessedSeparator: false,
    hadStrayChars,
    cleanText: cleaned,
  };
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
      return Number(`${head || '0'}.${tail}`);
    }
  }

  // Точность неизвестна — считаем десятичным последний разделитель.
  const m = cleaned.match(/^(.*)[.,](\d+)$/);
  if (!m) return null;
  const head = m[1].replace(/[.,]/g, '');
  if (!/^\d*$/.test(head)) return null;
  return Number(`${head || '0'}.${m[2]}`);
}
