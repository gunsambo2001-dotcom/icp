// Починка одного ошибочно прочитанного знака в цене.
//
// На реальных прогонах Tesseract на одной машине систематически путает 5 и 9:
// «58,327» → «98,327», «58,212» → «98,212», а иногда просто теряет цифру
// («58,327» → «08,327»). Голосование по нескольким чтениям это не лечит, потому
// что ошибаются все варианты одинаково.
//
// Зато цена на графике линейна по высоте: если инструмент найден, каждый уровень
// предсказывается по двум другим и краям зон с точностью до десятых процента.
// Значит можно проверить ровно одну правку — замену или вставку ОДНОЙ цифры — и
// принять её только если она единственная и попадает в предсказание.
//
// Так «98,212» при предсказании 58 086 чинится в «58,212», «08,327» при
// предсказании 58 324 — в «58,327», а верное значение не трогается вовсе.

const MATCH_TOLERANCE = 0.006; // правка принимается, если попала в 0.6% от предсказания
// Во сколько раз правка должна быть точнее текущего чтения.
const MIN_IMPROVEMENT = 10;
// Чиним только ГРУБЫЕ ошибки: предсказание по геометрии само имеет погрешность
// около 0,1% (подписи на графике сдвинуты, чтобы не перекрывать друг друга),
// а это ровно размер одной цифры в середине цены. Поэтому «поправить» 61,303 на
// 61,353 геометрия тоже «умеет» — и это портит верное чтение. Грубые ошибки
// (58,327 → 98,327, то есть 68%) от погрешности отличимы надёжно.
const MIN_GROSS_DEVIATION = 0.02;

/**
 * @param {{value:number|null, rawText:string, decimals:number|null}} candidate
 * @param {number} predicted — цена на этой высоте по геометрии
 * @returns {null|{value:number, text:string}} — исправленное значение или null
 */
export function repairOneDigit(candidate, predicted) {
  const value = candidate?.value;
  if (value == null || !(predicted > 0)) return null;

  const currentDev = Math.abs(value - predicted) / predicted;
  if (!(currentDev > MIN_GROSS_DEVIATION)) return null;

  const digits = String(candidate.rawText || '').replace(/\D/g, '');
  if (digits.length < 3) return null;
  const decimals = Number.isInteger(candidate.decimals) ? candidate.decimals : 0;
  if (decimals >= digits.length) return null;

  const toValue = (s) => (decimals > 0
    ? Number(`${s.slice(0, -decimals)}.${s.slice(-decimals)}`)
    : Number(s));

  // Одинаковые значения, полученные из разных строк, считаем одним вариантом.
  const byValue = new Map();
  const consider = (s) => {
    const v = toValue(s);
    if (!Number.isFinite(v) || v <= 0) return;
    const dev = Math.abs(v - predicted) / predicted;
    if (dev > MATCH_TOLERANCE) return;
    const prev = byValue.get(v);
    if (!prev || dev < prev.dev) byValue.set(v, { dev, text: s });
  };

  // Замена одной цифры: 98,212 → 58,212.
  for (let i = 0; i < digits.length; i++) {
    for (let d = 0; d <= 9; d++) {
      if (String(d) === digits[i]) continue;
      consider(digits.slice(0, i) + d + digits.slice(i + 1));
    }
  }
  // Вставка одной цифры: 08,327 → 58,327.
  for (let i = 0; i <= digits.length; i++) {
    for (let d = 0; d <= 9; d++) {
      consider(digits.slice(0, i) + d + digits.slice(i));
    }
  }

  // Ни одного варианта, попадающего в предсказание, — не гадаем.
  if (!byValue.size) return null;
  // Берём ближайший к предсказанию. Точность предсказания ~0.2% (подписи на
  // графике сдвинуты, чтобы не перекрывать друг друга), поэтому различить
  // соседние цифры внутри варианта нельзя — но грубую ошибку (5→9) исправит.
  const [fixedValue, info] = [...byValue.entries()].sort((a, b) => a[1].dev - b[1].dev)[0];
  // Правка должна быть заметно точнее того, что прочитано, — иначе это не
  // исправление ошибки, а подмена верного значения соседним.
  if (!(info.dev * MIN_IMPROVEMENT < currentDev)) return null;
  const text = decimals > 0
    ? `${info.text.slice(0, -decimals)},${info.text.slice(-decimals)}`
    : info.text;
  return { value: fixedValue, text };
}
