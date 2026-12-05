/* SVG chess board: boardSVG(fen, {flip, from, to, sel, dots}) */
(function () {
  const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
  const FILES = "abcdefgh";

  window.boardSVG = function (fen, opts) {
    const { flip = false, from = null, to = null, sel = null, dots = [] } = opts || {};
    const grid = fen.split(" ")[0].split("/").map((row) => {
      const out = [];
      for (const ch of row) {
        if (/\d/.test(ch)) for (let k = 0; k < Number(ch); k++) out.push(null);
        else out.push(ch);
      }
      return out;
    });
    const pos = (r, c) => [(flip ? 7 - c : c) * 40, (flip ? 7 - r : r) * 40];

    let svg = '<svg viewBox="0 0 320 320" role="img" aria-label="Chess position">';
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const [x, y] = pos(r, c), name = FILES[c] + (8 - r);
      svg += `<rect x="${x}" y="${y}" width="40" height="40" class="${(r + c) % 2 ? "sq-d" : "sq-l"}"/>`;
      if (name === from || name === to) svg += `<rect x="${x}" y="${y}" width="40" height="40" class="hl"/>`;
      const dark = (r + c) % 2 ? "co-l" : "co-d"; // label takes the other square's colour
      if ((flip ? 7 - c : c) === 0) svg += `<text x="${x + 2.5}" y="${y + 10}" class="co ${dark}">${8 - r}</text>`;
      if ((flip ? 7 - r : r) === 7) svg += `<text x="${x + 37.5}" y="${y + 37}" class="co ${dark} e">${FILES[c]}</text>`;
    }
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const p = grid[r][c];
      if (!p) continue;
      const [x, y] = pos(r, c);
      svg += `<text x="${x + 20}" y="${y + 31}" class="pc ${p === p.toUpperCase() ? "w" : "b"}">${GLYPH[p.toLowerCase()]}\uFE0E</text>`;
    }
    for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
      const name = FILES[c] + (8 - r), [x, y] = pos(r, c);
      if (name === sel) svg += `<rect x="${x + 1.5}" y="${y + 1.5}" width="37" height="37" class="sel"/>`;
      if (dots.includes(name)) svg += grid[r][c]
        ? `<circle cx="${x + 20}" cy="${y + 20}" r="17" class="dot ring"/>`
        : `<circle cx="${x + 20}" cy="${y + 20}" r="6" class="dot"/>`;
    }
    return svg + "</svg>";
  };

  /** Which square a pointer event landed on, from the svg's on-screen box. */
  window.squareAt = function (svg, e, flip) {
    const r = svg.getBoundingClientRect();
    let c = Math.floor(((e.clientX - r.left) / r.width) * 8);
    let row = Math.floor(((e.clientY - r.top) / r.height) * 8);
    if (c < 0 || c > 7 || row < 0 || row > 7) return null;
    if (flip) { c = 7 - c; row = 7 - row; }
    return FILES[c] + (8 - row);
  };
})();
                                                                                           
