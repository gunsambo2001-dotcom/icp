// Геометрия инструмента «Лонг/шорт позиция»: где вход, стоп и цель на самом деле.
//
// Зачем: на графике, кроме плашек инструмента, бывают нарисованные вручную
// горизонтальные линии — у них тоже есть подпись с ценой, и она может лежать
// ближе к входу, чем настоящая цель. На DOGE и Pumpfun такая линия и
// выигрывала: за тейк принималось значение внутри бокса, а не его граница.
//
// Инструмент рисует две залитые зоны: убыточную (красную) и прибыльную
// (зелёную). Их общая граница — вход, дальний край прибыльной зоны — цель,
// дальний край убыточной — стоп. Это устойчиво к цвету плашек, к порядку
// лонг/шорт и к лишним линиям.
//
// Пороги взяты по реальным снапшотам: заливка тёмная (красная ~ (60,23,26),
// зелёная ~ (14,43,38)) и заметно темнее тел свечей, поэтому фильтр по
// яркости отделяет зону от свечей.

const SEARCH_FROM = 0.45; // левее зоны инструмента
const SEARCH_TO = 0.94; // правее — уже колонка цен
const ROW_MIN_PX = 80; // сколько пикселей заливки должно быть в строке
const MIN_BLOCK_ROWS = 10;

function isRedFill(r, g, b) {
  return r > 45 && r < 115 && g < 50 && b < 50 && r - g > 18;
}

function isGreenFill(r, g, b) {
  return g > 30 && g < 95 && r < 40 && b < 65 && g - r > 12;
}

/**
 * @param {{width:number,height:number,getPixel:(x:number,y:number)=>number[]}} image
 * @returns {null|{boundaryY:number, profitEdgeY:number, lossEdgeY:number, topY:number, bottomY:number, direction:'long'|'short'}}
 */
export function findPositionBox(image) {
  const { width: w, height: h, getPixel } = image;
  const x0 = Math.floor(w * SEARCH_FROM);
  const x1 = Math.floor(w * SEARCH_TO);

  const redRows = [];
  const greenRows = [];
  for (let y = 0; y < h; y++) {
    let red = 0;
    let green = 0;
    for (let x = x0; x < x1; x += 2) {
      const [r, g, b] = getPixel(x, y);
      if (isRedFill(r, g, b)) red++;
      else if (isGreenFill(r, g, b)) green++;
    }
    if (red > ROW_MIN_PX / 2) redRows.push(y);
    if (green > ROW_MIN_PX / 2) greenRows.push(y);
  }

  const redBlock = span(redRows);
  const greenBlock = span(greenRows);
  if (!redBlock || !greenBlock) return null;

  // Лонг: прибыль над входом (зелёная зона сверху), убыток снизу.
  if (greenBlock.y1 < redBlock.y0) {
    return {
      direction: 'long',
      topY: greenBlock.y0,
      bottomY: redBlock.y1,
      boundaryY: Math.round((greenBlock.y1 + redBlock.y0) / 2),
      profitEdgeY: greenBlock.y0,
      lossEdgeY: redBlock.y1,
    };
  }
  // Шорт: зелёная зона снизу.
  if (redBlock.y1 < greenBlock.y0) {
    return {
      direction: 'short',
      topY: redBlock.y0,
      bottomY: greenBlock.y1,
      boundaryY: Math.round((redBlock.y1 + greenBlock.y0) / 2),
      profitEdgeY: greenBlock.y1,
      lossEdgeY: redBlock.y0,
    };
  }
  return null;
}

function span(rows) {
  if (rows.length < MIN_BLOCK_ROWS) return null;
  return { y0: rows[0], y1: rows[rows.length - 1] };
}
