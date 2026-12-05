(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const views = { dash: $("#v-dash"), analyze: $("#v-analyze"), story: $("#v-story") };
  const show = (name) => {
    for (const k in views) views[k].hidden = k !== name;
    $("#tab-dash").classList.toggle("on", name === "dash");
    $("#tab-analyze").classList.toggle("on", name !== "dash");
    window.scrollTo(0, 0);
  };
  document.querySelectorAll(".tab[data-view]").forEach((t) => t.addEventListener("click", () => show(t.dataset.view)));

  const CFG = { quick: { depth: 8, ms: 150 }, standard: { depth: 10, ms: 300 }, thorough: { depth: 12, ms: 700 } };
  const DRAWS = new Set(["agreed", "repetition", "stalemate", "insufficient", "50move", "timevsinsufficient"]);
  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

  let run = 0, pool = [], state = null;

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  // ================= Data =================
  async function fetchGames(user, type, limit) {
    const res = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user)}/games/archives`);
    if (res.status === 404) throw new Error("not-found");
    if (!res.ok) throw new Error("network");
    const { archives } = await res.json();
    const out = [];
    for (let i = archives.length - 1; i >= 0 && out.length < limit; i--) {
      const r = await fetch(archives[i]);
      if (!r.ok) continue;
      const { games } = await r.json();
      for (let k = games.length - 1; k >= 0 && out.length < limit; k--) {
        const g = games[k];
        if (g.rules !== "chess" || !g.pgn) continue;
        if (type !== "all" && g.time_class !== type) continue;
        out.push(g);
      }
    }
    return out;
  }

  async function fetchAllTime(user) {
    try {
      const r = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user)}/stats`);
      if (!r.ok) return null;
      const s = await r.json();
      let w = 0, l = 0, d = 0;
      for (const k of ["chess_daily", "chess_rapid", "chess_bullet", "chess_blitz"]) {
        const rec = s[k] && s[k].record;
        if (rec) { w += rec.win || 0; l += rec.loss || 0; d += rec.draw || 0; }
      }
      return w + l + d ? { w, l, d, t: w + l + d } : null;
    } catch (_) { return null; }
  }

  function parseGame(g, user) {
    try {
      const me = g.white.username.toLowerCase() === user ? "white" : "black";
      const opp = me === "white" ? "black" : "white";
      const chess = new Chess();
      if (!chess.load_pgn(g.pgn)) return null;
      const moves = chess.history({ verbose: true });
      if (!moves.length) return null;
      const replay = new Chess();
      const fens = [replay.fen()];
      for (const m of moves) {
        replay.move({ from: m.from, to: m.to, promotion: m.promotion });
        fens.push(replay.fen());
      }
      return {
        url: g.url, me, moves, fens, finalFen: fens[fens.length - 1],
        oppName: g[opp].username, oppRating: g[opp].rating, myRating: g[me].rating,
        result: g[me].result, mate: g[opp].result === "checkmated" && replay.in_checkmate(),
        myMoves: Math.ceil(moves.length / 2), timeClass: g.time_class, ended: g.end_time, oppResult: g[opp].result,
        opening: Stats.openingName(g.pgn), caps: Stats.capsOf(moves, me),
        mateBy: g[opp].result === "checkmated" && replay.in_checkmate() ? moves[moves.length - 1].piece : null,
      };
    } catch (_) { return null; } // a malformed game is skipped, never fatal
  }
  const outcome = (g) => (g.result === "win" ? "win" : DRAWS.has(g.result) ? "draw" : "loss");

  const cacheKey = (g) => `chessrecap:v2:${state.user}:${state.cfg.depth}:${g.url}`;
  const loadCache = (g) => { try { return JSON.parse(localStorage.getItem(cacheKey(g))); } catch (_) { return null; } };
  const saveCache = (g, r) => { try { localStorage.setItem(cacheKey(g), JSON.stringify(r)); } catch (_) {} };

  // ================= Dashboard list + status =================
  const ROAD_TEXT = { wait: "Waiting", prog: "In progress", done: "Completed", na: "Unavailable" };
  function setRoad(k, st) {
    const li = document.querySelector(`#road li[data-k="${k}"]`);
    li.className = st === "na" ? "wait" : st;
    li.querySelector("small").textContent = ROAD_TEXT[st];
  }
  function setStatus(text, kind) {
    const el = $("#status");
    el.textContent = text || "";
    el.className = "status" + (kind ? " " + kind : "");
  }
  function landingError(text) {
    const el = $("#err");
    el.textContent = text || ""; el.hidden = !text;
    if (text) show("dash");
  }

  // ================= Run =================
  $("#form").addEventListener("submit", (e) => { e.preventDefault(); start($("#user").value.trim().toLowerCase()); });

  async function start(user) {
    if (!user) return;
    if (typeof Chess === "undefined") { landingError("chess.js failed to load (a blocker or network issue). Reload the page and try again."); return; }
    const myRun = ++run;
    pool.forEach((e) => e.terminate()); pool = [];
    try { history.replaceState(null, "", "?user=" + encodeURIComponent(user)); } catch (_) {}
    state = { user, games: [], results: {}, done: 0, total: 0, engineFailed: false, running: true, allTime: null, cfg: CFG[$("#depth").value] };
    const statsP = fetchAllTime(user).then((a) => { if (myRun === run) state.allTime = a; });
    landingError("");
    ["rating", "accuracy", "brilliant", "mate"].forEach((k) => setRoad(k, "wait"));
    $("#banner").hidden = true;
    $("#progress").hidden = false; $("#progress").removeAttribute("value");
    setStatus("Fetching your last 25 games from chess.com…");
    show("analyze");
    loadPuzzle(0);

    let raw;
    try { raw = await fetchGames(user, $("#type").value, 25); }
    catch (err) {
      landingError(err.message === "not-found" ? `There is no chess.com player called "${user}".` : "Couldn't reach chess.com. Check your connection and try again.");
      return;
    }
    if (myRun !== run) return;

    state.games = raw.map((g) => parseGame(g, user)).filter(Boolean);
    if (!state.games.length) { landingError("No finished standard games found for that player and filter."); return; }
    state.total = state.games.length;
    for (const g of state.games) {
      const c = loadCache(g);
      if (c) { state.results[g.url] = c; state.done++; }
    }
    const d = derive();
    $("#badge").textContent = `⚡ @${user}: ${d.wins.length} wins, ${state.games.length} games`;
    setRoad("rating", "done"); setRoad("mate", "done");
    setRoad("accuracy", "prog"); setRoad("brilliant", "prog");
    const allCached = state.done === state.total;
    update();
    await analyzeAll(myRun);
    if (myRun !== run) return;
    state.running = false;
    finish();
    if (allCached) { await statsP; if (myRun === run) buildStory(); } // nothing to compute: go straight to the recap
  }

  function finish() {
    $("#progress").hidden = true;
    if (state.engineFailed) {
      setRoad("accuracy", "na"); setRoad("brilliant", "na");
      setStatus("The chess engine couldn't load, so accuracy and brilliant moves are unavailable. A partial recap is ready.", "bad");
    } else {
      setRoad("accuracy", "done"); setRoad("brilliant", "done");
      setStatus("✓ Analysis complete", "ok"); snd("chime");
    }
    $("#banner").hidden = false;
  }

  function update() {
    if (!state.running) return;
    $("#progress").max = state.total; $("#progress").value = state.done;
    if (!state.engineFailed) setStatus(`Analysing games: ${state.done} of ${state.total} done.`);
  }

  async function analyzeAll(myRun) {
    const pending = state.games.filter((g) => !state.results[g.url]);
    if (!pending.length) return;
    setStatus("Starting the chess engine…");
    let first;
    try { first = await createEngine(); } catch (_) { state.engineFailed = true; return; }
    if (myRun !== run) { first.engine.terminate(); return; }
    pool = [first.engine];
    setStatus(`Engine ready (${first.mode === "local" ? "hosted with the site" : "from CDN"}).`);

    let idx = 0;
    const work = async (engine) => {
      while (myRun === run) {
        const g = pending[idx++];
        if (!g) break;
        try {
          const res = await analyzeGame(engine, g, state.cfg, () => myRun === run);
          if (myRun !== run) return;
          state.results[g.url] = res; saveCache(g, res);
        } catch (_) {
          if (myRun !== run) return;
          state.results[g.url] = { failed: true, brilliants: [], accuracy: null };
        }
        state.done++; update();
      }
    };
    const size = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    const helpers = [];
    for (let i = 1; i < Math.min(size, pending.length); i++) {
      helpers.push(createEngine({ src: first.src, mode: first.mode }).then(async (r) => {
        if (myRun !== run) { r.engine.terminate(); return; }
        pool.push(r.engine); await work(r.engine);
      }).catch(() => {}));
    }
    await Promise.all([work(first.engine), ...helpers]);
  }

  // ================= Puzzle =================
  const PUZZLES = [
    { name: "Back rank", fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", from: "a1", to: "a8" },
    { name: "Scholar's mate", fen: "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 0 1", from: "h5", to: "f7" },
    { name: "Queen and king", fen: "7k/5Q2/6K1/8/8/8/8/8 w - - 0 1", from: "f7", to: "g7" },
    { name: "Fool's mate", fen: "rnbqkbnr/pppp1ppp/8/4p3/6P1/5P2/PPPPP2P/RNBQKBNR b KQkq - 0 2", from: "d8", to: "h4" },
    { name: "Rook and king", fen: "k7/8/1K6/8/8/8/8/7R w - - 0 1", from: "h1", to: "h8" },
  ];
  let pz = null, pzIndex = 0;

  function loadPuzzle(i) {
    pzIndex = i % PUZZLES.length;
    const p = PUZZLES[pzIndex], chess = new Chess(p.fen);
    pz = { p, chess, sel: null, solved: false, flip: chess.turn() === "b" };
    $("#pz-name").textContent = p.name;
    $("#pz-turn").textContent = `${chess.turn() === "w" ? "White" : "Black"} to move. Tap a piece, then tap where it goes.`;
    $("#pz-msg").textContent = "";
    $("#pz-answer").textContent = "Answer";
    drawPuzzle();
  }
  function drawPuzzle() {
    const c = pz.chess;
    const dots = pz.sel ? c.moves({ square: pz.sel, verbose: true }).map((m) => m.to) : [];
    $("#pz-board").innerHTML = boardSVG(c.fen(), { flip: pz.flip, sel: pz.sel, dots });
  }
  function solved(msg) {
    snd("chime");
    pz.solved = true; pz.sel = null;
    $("#pz-msg").textContent = msg;
    $("#pz-answer").textContent = "Next puzzle";
    drawPuzzle();
  }

  $("#pz-board").addEventListener("click", (e) => {
    const svg = $("#pz-board svg");
    if (!pz || pz.solved || !svg) return;
    const sq = squareAt(svg, e, pz.flip);
    if (!sq) return;
    const c = pz.chess, piece = c.get(sq);
    if (piece && piece.color === c.turn()) { pz.sel = sq; $("#pz-msg").textContent = ""; return drawPuzzle(); }
    if (!pz.sel) return;
    const mv = c.move({ from: pz.sel, to: sq, promotion: "q" });
    if (!mv) { pz.sel = null; return drawPuzzle(); }
    if (c.in_checkmate()) return solved(`Checkmate with ${mv.san}. Well spotted.`);
    c.undo(); pz.sel = null;
    $("#pz-msg").textContent = `${mv.san} is not checkmate. Try again.`;
    drawPuzzle();
  });
  $("#pz-reset").addEventListener("click", () => loadPuzzle(pzIndex));
  $("#pz-hint").addEventListener("click", () => {
    if (!pz || pz.solved) return;
    pz.sel = pz.p.from;
    $("#pz-msg").textContent = "This is the piece to move.";
    drawPuzzle();
  });
  $("#pz-answer").addEventListener("click", () => {
    if (pz.solved) return loadPuzzle(pzIndex + 1);
    const c = new Chess(pz.p.fen);
    const mv = c.move({ from: pz.p.from, to: pz.p.to, promotion: "q" });
    pz.chess = c;
    solved(`Answer: ${mv.san}`);
  });

  // ================= Story =================
  function derive() {
    const games = state.games;
    const wins = games.filter((g) => outcome(g) === "win");
    const bigWin = [...wins].sort((a, b) => b.oppRating - a.oppRating)[0] || null;
    const fastMate = wins.filter((g) => g.mate).sort((a, b) => a.myMoves - b.myMoves)[0] || null;
    let bestAcc = null; const accs = [], brill = [];
    for (const g of games) {
      const r = state.results[g.url];
      if (!r || r.failed) continue;
      if (r.accuracy != null) { accs.push(r.accuracy); if (!bestAcc || r.accuracy > bestAcc.acc) bestAcc = { g, acc: r.accuracy }; }
      for (const b of r.brilliants || []) brill.push({ g, b });
    }
    brill.sort((x, y) => (y.b.deficit - x.b.deficit) || (y.b.wa - x.b.wa));
    const avgAcc = accs.length ? accs.reduce((a, b) => a + b, 0) / accs.length : null;
    return { wins, bigWin, fastMate, bestAcc, brill, avgAcc };
  }

  const meta = (g) => `${cap(g.timeClass)}${g.ended ? ", " + new Date(g.ended * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : ""}`;
  const link = (g) => `<a href="${esc(g.url)}" target="_blank" rel="noopener">Open the game on chess.com</a>`;
  const brd = (g, fen, x) => `<div class="board">${boardSVG(fen, { flip: g.me === "black", ...(x || {}) })}</div>`;

  const PN = { p: "Pawn", n: "Knight", b: "Bishop", r: "Rook", q: "Queen", k: "King" };
  const rpHtml = (g, ply) => `<div class="rp"><button type="button" data-rp="start" aria-label="First move">⏮</button><button type="button" data-rp="prev" aria-label="Previous move">◀</button><span>Move ${Math.ceil(ply / 2)} of ${Math.ceil(g.moves.length / 2)}</span><button type="button" data-rp="next" aria-label="Next move">▶</button><button type="button" data-rp="end" aria-label="Last move">⏭</button></div>`;
  const bars = (obj, tot, cls) => Object.keys(obj).map((k) => `<div class="pbar ${cls}"><span>${k}</span><div><i style="width:${Math.round((obj[k] / tot) * 100)}%"></i></div><em>${obj[k]}</em></div>`).join("") || `<p class="meta">None</p>`;

  function ratingSvg(R) {
    const span = Math.max(R.max - R.min, 1), n = R.pts.length;
    const xy = R.pts.map((p, i) => [10 + (i / (n - 1)) * 280, 110 - ((p.r - R.min) / span) * 100]);
    const pk = xy[R.pts.indexOf(R.peak)];
    return `<svg class="line" viewBox="0 0 300 120" role="img" aria-label="Rating over your last games"><polyline points="${xy.map((p) => p.join(",")).join(" ")}"/><circle cx="${pk[0]}" cy="${pk[1]}" r="5"/></svg>`;
  }

  function slides() {
    const d = derive(), G = state.games, n = G.length;
    const w = d.wins.length, l = G.filter((g) => outcome(g) === "loss").length, dr = n - w - l;
    const S = [], push = (t, h, m, b, rp) => S.push({ t, h, m: m || "", b: b || "", rp });
    const withReplay = (g, ply, x) => brd(g, g.fens[ply], x) + rpHtml(g, ply);

    // 1. games played
    const A = state.allTime, tot = A || { w, l, d: dr, t: n };
    push(A ? "All-time games on chess.com" : `@${esc(state.user)}`, `${tot.t.toLocaleString()} games`,
      A ? `@${esc(state.user)}: daily, rapid, blitz and bullet combined.` : `Your last ${n} games${d.avgAcc != null ? `, ${d.avgAcc.toFixed(1)}% average accuracy` : ""}.`,
      `<div class="trio"><div><b>${tot.w.toLocaleString()}</b><span>Wins</span></div><div><b>${tot.d.toLocaleString()}</b><span>Draws</span></div><div><b>${tot.l.toLocaleString()}</b><span>Losses</span></div></div>`);

    // 2. opening identity
    const O = Stats.openings(G);
    if (O) push("Opening identity", `You are ${/^[aeiou]/i.test(O.top.name) ? "an" : "a"} ${esc(O.top.name)} player`,
      `${O.top.pct}% of your last ${n} games (${O.top.n} games).${O.weapon ? ` Secret weapon: ${esc(O.weapon.name)}, ${O.weapon.w} of ${O.weapon.n} won.` : ""}`);
    else push("Opening identity", "Not enough data", "Opening names weren't available for these games.");

    // 3. time of day
    const T = Stats.timeOfDay(G);
    push("Time of day", T.best ? T.best.title : "Not enough data",
      T.best ? `You won ${T.best.pct}% of games played ${T.best.label} (${T.best.n} games). Times use this device's clock.` : "Needs at least 2 games in one time window.",
      `<div class="bars">${T.buckets.map((b) => `<div class="bar"><i class="${b.n ? "" : "none"}" style="height:${b.n ? Math.max(b.pct, 4) : 3}%"></i><small>${b.short}</small></div>`).join("")}</div>`);

    // 4. rating journey
    const R = Stats.ratingSeries(G);
    if (R) push("Rating journey", `Peak ${R.peak.r}`,
      `${cap(R.timeClass)}, ${R.pts.length} games. Peak on ${new Date(R.peak.t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })}.`, ratingSvg(R));
    else push("Rating journey", "Not enough data", "Needs at least 2 games in the same time control.");

    // 5. biggest win
    if (d.bigWin) { const g = d.bigWin, diff = g.oppRating - g.myRating, ply = g.moves.length;
      push("Highest-rated player you beat", `${esc(g.oppName)}, rated ${g.oppRating}`,
        `${meta(g)}. Won on move ${Math.ceil(ply / 2)}. You were ${g.myRating}, ${diff > 0 ? `${diff} points below them` : diff < 0 ? `${-diff} points above them` : "evenly matched"}. ${link(g)}`, withReplay(g, ply), { g, ply });
    } else push("Highest-rated player you beat", "No wins in these games");

    // 6. fastest mate
    if (d.fastMate) { const g = d.fastMate, ply = g.moves.length;
      push("Fastest checkmate", `Mated ${esc(g.oppName)} in ${g.myMoves} moves`, `${meta(g)}, you played ${g.me}. ${link(g)}`, withReplay(g, ply), { g, ply });
    } else push("Fastest checkmate", "No mates", "You didn't win by checkmate in these games.");

    // 7. most accurate game
    if (d.bestAcc) { const g = d.bestAcc.g, ply = g.moves.length;
      push("Your most accurate game", `${d.bestAcc.acc.toFixed(1)}% vs ${esc(g.oppName)}`,
        `${meta(g)}, ${g.myMoves} moves, ${{ win: "a win", draw: "a draw", loss: "a loss" }[outcome(g)]}. ${link(g)}`, withReplay(g, ply), { g, ply });
    } else push("Your most accurate game", "Unavailable", state.engineFailed ? "The engine didn't load." : "Not enough analysed moves.");

    // 8. brilliant moves
    if (d.brill.length) { const c = d.brill[0], more = d.brill.slice(1, 5).map((x) => `${x.b.moveNo}. ${esc(x.b.san)}`).join(", ");
      const ply = (c.b.moveNo - 1) * 2 + (c.g.me === "white" ? 1 : 2);
      push("Brilliant moves", `${d.brill.length} found`,
        `Best one: move ${c.b.moveNo}, ${esc(c.b.san)} against ${esc(c.g.oppName)}. You gave up about ${c.b.deficit} points of material and the engine still liked your position.${more ? ` Also: ${more}.` : ""} ${link(c.g)}`,
        withReplay(c.g, ply, { from: c.b.from, to: c.b.to }), { g: c.g, ply });
    } else push("Brilliant moves", state.engineFailed ? "Unavailable" : "None this time", state.engineFailed ? "The engine didn't load." : "They are rare: a real sacrifice that also holds up.");

    // 9. quick guess
    const Q = Stats.quiz(G);
    push("Quick guess", `How many of your last ${n} games ended with you checkmated?`, "",
      `<div class="quiz" data-answer="${Q.answer}" data-n="${n}"><div class="opts">${Q.options.map((o) => `<button type="button" data-quiz="${o}">${o}</button>`).join("")}</div><p class="reveal"></p></div>`);

    // 10. MVP piece
    const M = Stats.mvp(G);
    if (M) push("MVP piece", `The ${M.name}`, `Your ${M.name.toLowerCase()}s made ${M.caps} captures worth ${M.pts} points of material and delivered ${M.mates} checkmate${M.mates === 1 ? "" : "s"}.`);
    else push("MVP piece", "No captures found", "");

    // 11. how games end
    const E = Stats.endings(G);
    push("How your games end", E.w ? "How you win, how you lose" : "No wins yet", "",
      `<p class="sub2">Your wins</p>${bars(E.wins, E.w || 1, "")}<p class="sub2">Your losses</p>${bars(E.losses, E.l || 1, "loss")}`);

    // 12. streaks
    const K = Stats.streaks(G), a2 = K.afterTwo;
    const tip = a2.n >= 3 && a2.w / a2.n < K.winRate ? `After two losses in a row you won ${a2.w} of ${a2.n}. Take a 15-minute break be
