/* Pure helpers for the recap slides. No DOM, no chess.js: they work on already-parsed games. */
(function () {
  "use strict";
  const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const PIECE = { p: "Pawn", n: "Knight", b: "Bishop", r: "Rook", q: "Queen", k: "King" };
  const chrono = (G) => [...G].sort((a, b) => a.ended - b.ended);
  const won = (g) => g.result === "win";
  const lost = (g) => !won(g) && !["agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"].includes(g.result);

  function openingName(pgn) {
    const m = /\[ECOUrl "([^"]+)"\]/.exec(pgn || "");
    if (!m) return null;
    let seg = m[1].split("/").pop();
    try { seg = decodeURIComponent(seg); } catch (_) {}
    const out = [];
    for (const p of seg.split("-")) { if (/^\d/.test(p)) break; out.push(p); }
    return out.slice(0, 4).join(" ") || null;
  }

  /** Move tokens from a PGN: drops headers, {comments}, (variations), $NAGs, move numbers and the result. */
  function pgnTokens(pgn) {
    return String(pgn || "").split("\n").filter((l) => !l.trim().startsWith("[")).join(" ")
      .replace(/\{[^}]*\}/g, " ").replace(/\([^)]*\)/g, " ").replace(/\$\d+/g, " ")
      .replace(/\d+\.(\.\.)?/g, " ").replace(/1-0|0-1|1\/2-1\/2|\*/g, " ")
      .split(/\s+/).filter(Boolean);
  }

  function capsOf(moves, me) {
    const color = me === "white" ? "w" : "b", pts = {}, cnt = {};
    for (const m of moves) {
      if (m.color !== color || !m.captured) continue;
      pts[m.piece] = (pts[m.piece] || 0) + VAL[m.captured];
      cnt[m.piece] = (cnt[m.piece] || 0) + 1;
    }
    return { pts, cnt };
  }

  function openings(G) {
    const map = new Map();
    for (const g of G) {
      if (!g.opening) continue;
      const o = map.get(g.opening) || { name: g.opening, n: 0, w: 0 };
      o.n++; if (won(g)) o.w++;
      map.set(g.opening, o);
    }
    const all = [...map.values()];
    if (!all.length) return null;
    const total = all.reduce((a, o) => a + o.n, 0);
    const top = all.reduce((a, o) => (o.n > a.n ? o : a));
    const cands = all.filter((o) => o.n >= 2).sort((a, b) => b.w / b.n - a.w / a.n || b.n - a.n);
    return { top: { ...top, pct: Math.round((top.n / total) * 100) }, weapon: cands[0] || null };
  }

  const TITLES = ["Night Owl", "Early Bird", "Morning Player", "Afternoon Player", "Evening Player", "Late-Night Player"];
  function timeOfDay(G) {
    const B = TITLES.map((title, i) => ({ title, label: `${i * 4}:00 to ${i * 4 + 4}:00`, short: `${i * 4}-${i * 4 + 4}`, n: 0, w: 0 }));
    for (const g of G) {
      const b = B[Math.floor(new Date(g.ended * 1000).getHours() / 4)];
      b.n++; if (won(g)) b.w++;
    }
    B.forEach((b) => { b.pct = b.n ? Math.round((b.w / b.n) * 100) : 0; });
    const ok = B.filter((b) => b.n >= 2).sort((a, b) => b.pct - a.pct || b.n - a.n);
    return { buckets: B, best: ok[0] || null };
  }

  function ratingSeries(G) {
    if (!G.length) return null;
    const counts = {};
    G.forEach((g) => { counts[g.timeClass] = (counts[g.timeClass] || 0) + 1; });
    const timeClass = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
    const pts = chrono(G.filter((g) => g.timeClass === timeClass && g.myRating)).map((g) => ({ t: g.ended, r: g.myRating }));
    if (pts.length < 2) return null;
    const peak = pts.reduce((a, p) => (p.r > a.r ? p : a));
    return { timeClass, pts, peak, min: Math.min(...pts.map((p) => p.r)), max: peak.r };
  }

  function mvp(G) {
    const pts = {}, cnt = {}, mates = {};
    for (const g of G) {
      for (const k in g.caps.pts) { pts[k] = (pts[k] || 0) + g.caps.pts[k]; cnt[k] = (cnt[k] || 0) + g.caps.cnt[k]; }
      if (g.mate && g.mateBy) mates[g.mateBy] = (mates[g.mateBy] || 0) + 1;
    }
    const keys = Object.keys(pts);
    if (!keys.length) return null;
    const k = keys.sort((a, b) => pts[b] - pts[a])[0];
    return { piece: k, name: PIECE[k], pts: pts[k], caps: cnt[k], mates: mates[k] || 0 };
  }

  function endings(G) {
    const group = (c) => (c === "checkmated" ? "Checkmate" : c === "resigned" ? "Resignation" : c === "timeout" ? "Timeout" : "Other");
    const wins = {}, losses = {};
    let w = 0, l = 0;
    for (const g of G) {
      if (won(g)) { const k = group(g.oppResult); wins[k] = (wins[k] || 0) + 1; w++; }
      else if (lost(g)) { const k = group(g.result); losses[k] = (losses[k] || 0) + 1; l++; }
    }
    return { wins, losses, w, l };
  }

  function streaks(G) {
    const C = chrono(G);
    let win = 0, loss = 0, cw = 0, cl = 0;
    for (const g of C) {
      if (won(g)) { cw++; cl = 0; } else if (lost(g)) { cl++; cw = 0; } else { cw = 0; cl = 0; }
      win = Math.max(win, cw); loss = Math.max(loss, cl);
    }
    const afterTwo = { n: 0, w: 0 };
    for (let i = 2; i < C.length; i++) {
      if (lost(C[i - 1]) && lost(C[i - 2])) { afterTwo.n++; if (won(C[i])) afterTwo.w++; }
    }
    return { win, loss, afterTwo, winRate: C.length ? C.filter(won).length / C.length : 0 };
  }

  function quiz(G) {
    const t = G.filter((g) => g.result === "checkmated").length;
    const opts = [t];
    for (const c of [t + 3, t + 7, t + 1, t + 5, Math.max(0, t - 3), Math.max(0, t - 1)]) {
      if (opts.length < 3 && !opts.includes(c)) opts.push(c);
    }
    return { answer: t, options: opts.sort((a, b) => a - b) };
  }

  window.Stats = { openingName, pgnTokens, capsOf, openings, timeOfDay, ratingSeries, mvp, endings, streaks, quiz };
})();
