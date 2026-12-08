// Пара / таймфрейм — из текста, который OCR видит на всей картинке целиком
// (не из вырезанных плашек). Профиль-независимо: эти подписи на desktop и
// mobile выглядят одинаково текстово, разница только в раскладке экрана.
//
// Направление (Long/Short) здесь СОЗНАТЕЛЬНО не ищется: слово LONG/SHORT
// физически не печатается инструментом риск/прибыль TradingView ни на
// одном из проверенных скриншотов — искать его текстом бессмысленно.
// Направление определяется по геометрии плашек, см. direction.js.
//
// Эта функция отдаёт только СЫРЫЕ base/quote, как они видны на экране
// («Bitcoin/USD», «BTCUSDT», «INJ/USD» — как получится). Что с этим делать
// (приводить к BTCUSDT и т.п.) решает отдельный слой — normalize-pair.js.
const PAIR_PATTERN = /\b([A-Z0-9]{2,15})\/?(USDT|USD|BUSD|USDC|BTC|ETH)\b/;

// Таймфреймы, которые реально бывают в TradingView. Без списка строка «365 H»
// из заголовка графика (размер кирпича Renko, число дней и т.п.) принималась за
// таймфрейм, и в форме появлялось «365 H».
const TF_UNITS = {
  m: [1, 2, 3, 5, 10, 15, 30, 45],
  min: [1, 2, 3, 5, 10, 15, 30, 45],
  h: [1, 2, 3, 4, 6, 8, 12],
  hr: [1, 2, 3, 4, 6, 8, 12],
  hour: [1, 2, 3, 4, 6, 8, 12],
  d: [1],
  day: [1],
  w: [1],
  week: [1],
  month: [1],
};

/** Первый таймфрейм из текста, который существует в TradingView (иначе null). */
function findTimeframe(text) {
  const re = /\b(\d{1,2})\s?(m|min|h|hr|hour|d|day|w|week|month)\b/gi;
  for (const m of text.matchAll(re)) {
    const n = Number(m[1]);
    const allowed = TF_UNITS[m[2].toLowerCase()];
    if (!allowed || !allowed.includes(n)) continue;
    const unit = m[2].toLowerCase();
    // Сравниваем строки целиком: у 'm' (минуты) и 'month' общий префикс, и
    // startsWith('m') превращал «15m» в «15M» (месяцы).
    const short = unit === 'm' || unit === 'min' ? 'm'
      : unit === 'h' || unit === 'hr' || unit === 'hour' ? 'h'
        : unit === 'd' || unit === 'day' ? 'D'
          : unit === 'w' || unit === 'week' ? 'W' : 'M';
    return { value: `${n}${short}`, found: m[0].trim() };
  }
  return null;
}

export function parseHeader(fullText) {
  const upper = fullText.toUpperCase();
  const lines = fullText.split('\n').map((l) => l.trim()).filter(Boolean);

  const pairMatch = upper.match(PAIR_PATTERN);
  const timeframe = findTimeframe(fullText);

  return {
    pair: pairMatch ? { base: pairMatch[1], quote: pairMatch[2], found: pairMatch[0] } : null,
    timeframe,
    lines, // на случай будущей более точной разметки
  };
}
