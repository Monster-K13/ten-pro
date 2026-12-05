/* Stockfish wrapper + game analysis. Needs chess.js (global Chess). */
(function () {
  "use strict";

  // Tried in order. Drop a copy of stockfish.js into /engine to make it self-hosted.
  const ENGINE_SOURCES = [
    "engine/stockfish.js",
    "https://cdnjs.cloudflare.com/ajax/libs/stockfish.js/10.0.2/stockfish.js",
    "https://cdn.jsdelivr.net/npm/stockfish.js@10.0.2/stockfish.js",
  ];

  class Engine {
    constructor(worker) {
      this.w = worker;
      this.listeners = new Set();
      worker.onmessage = (e) => {
        const line = typeof e.data === "string" ? e.data : e.data && e.data.data;
        if (typeof line === "string") this.listeners.forEach((fn) => fn(line));
      };
    }
    send(cmd) { this.w.postMessage(cmd); }
    terminate() { try { this.w.terminate(); } catch (_) {} }

    waitFor(prefix, timeout) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => { this.listeners.delete(fn); reject(new Error("timeout")); }, timeout);
        const fn = (line) => {
          if (line.startsWith(prefix)) { clearTimeout(t); this.listeners.delete(fn); resolve(line); }
        };
        this.listeners.add(fn);
      });
    }

    async init() {
      let p = this.waitFor("uciok", 12000);
      this.send("uci");
      await p;
      this.send("setoption name Hash value 16");
      p = this.waitFor("readyok", 12000);
      this.send("isready");
      await p;
    }

    /** Returns the evaluation in centipawns from White's point of view. */
    evaluate(fen, depth, movetime) {
      return new Promise((resolve, reject) => {
        let last = null;
        const stopTimer = setTimeout(() => this.send("stop"), movetime + 3000);
        const failTimer = setTimeout(() => { cleanup(); reject(new Error("engine timeout")); }, movetime + 12000);
        const cleanup = () => { clearTimeout(stopTimer); clearTimeout(failTimer); this.listeners.delete(fn); };
        const fn = (line) => {
          if (line.startsWith("info") && line.includes(" score ") && !/bound/.test(line)) {
            const m = line.match(/score (cp|mate) (-?\d+)/);
            if (m) last = { type: m[1], v: Number(m[2]) };
          } else if (line.startsWith("bestmove")) {
            cleanup();
            let cp = 0;
            if (last) {
              if (last.type === "cp") cp = last.v;
              else cp = last.v > 0 ? 10000 - last.v : -10000 - last.v;
            }
            resolve(fen.split(" ")[1] === "w" ? cp : -cp);
          }
        };
        this.listeners.add(fn);
        this.send("position fen " + fen);
        this.send(`go depth ${depth} movetime ${movetime}`);
      });
    }
  }

  async function startWorker(src, mode) {
    let worker;
    if (/^https?:/.test(src)) {
      let code = `importScripts(${JSON.stringify(src)});`;
      if (mode === "fetch") {
        const res = await fetch(src);
        if (!res.ok) throw new Error("fetch failed");
        code = await res.text();
      }
      worker = new Worker(URL.createObjectURL(new Blob([code], { type: "application/javascript" })));
    } else {
      worker = new Worker(src);
    }
    const failed = new Promise((_, rej) => { worker.onerror = () => rej(new Error("worker error")); });
    const engine = new Engine(worker);
    const ready = engine.init();
    ready.catch(() => {});
    try {
      await Promise.race([ready, failed]);
      return engine;
    } catch (e) {
      engine.terminate();
      throw e;
    }
  }

  /** Creates one engine. Pass a known-good source ({src, mode}) to skip the search. */
  window.createEngine = async function (preferred) {
    const attempts = preferred ? [preferred] : ENGINE_SOURCES.flatMap((src, i) =>
      !/^https?:/.test(src) ? [{ src, mode: "local" }] : i === 1 ? [{ src, mode: "import" }, { src, mode: "fetch" }] : [{ src, mode: "import" }]);
    for (const a of attempts) {
      try { return { engine: await startWorker(a.src, a.mode), src: a.src, mode: a.mode }; } catch (_) { /* try next */ }
    }
    throw new Error("No engine could be loaded");
  };

  // ---------- Scoring helpers ----------
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const winPct = (cp) => 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamp(cp, -1000, 1000))) - 1);
  const moveAccuracy = (before, after) =>
    clamp(103.1668 * Math.exp(-0.04354 * (before - after)) - 3.1669, 0, 100);

  const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  function materialDiff(chess, color) {
    let s = 0;
    for (const row of chess.board()) for (const sq of row) {
      if (sq) s += (sq.color === color ? 1 : -1) * VAL[sq.type];
    }
    return s;
  }
  // Captures-only search on material. Returns score for the side to move.
  function qsearch(chess, alpha, beta, depth) {
    const stand = materialDiff(chess, chess.turn());
    if (depth === 0 || stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
    const caps = chess.moves({ verbose: true })
      .filter((m) => m.captured)
      .sort((a, b) => (VAL[b.captured] * 10 - VAL[b.piece]) - (VAL[a.captured] * 10 - VAL[a.piece]));
    for (const m of caps) {
      chess.move({ from: m.from, to: m.to, promotion: m.promotion });
      const score = -qsearch(chess, -beta, -alpha, depth - 1);
      chess.undo();
      if (score >= beta) return score;
      if (score > alpha) alpha = score;
    }
    return alpha;
  }
  // How much material the mover gives up for good after best captures (in pawns).
  function sacrificeDeficit(fenBefore, move, color) {
    const c = new Chess(fenBefore);
    const before = materialDiff(c, color);
    c.move({ from: move.from, to: move.to, promotion: move.promotion });
    const after = -qsearch(c, -100, 100, 6);
    return before - after;
  }

  async function evalPosition(engine, fen, maybeFinal, cfg) {
    if (maybeFinal) {
      const c = new Chess(fen);
      if (c.in_checkmate()) return c.turn() === "w" ? -10000 : 10000;
      if (c.in_stalemate() || c.in_draw()) return 0;
    }
    return engine.evaluate(fen, cfg.depth, cfg.ms);
  }

  /** Analyses one parsed game. Resolves to { accuracy, brilliants, analyzed }. */
  window.analyzeGame = async function (engine, game, cfg, alive) {
    const n = game.moves.length;
    const START = 6; // skip the opening, where almost everything is book
    const evals = new Array(n + 1).fill(null);
    engine.send("ucinewgame");

    for (let i = START; i <= n; i++) {
      if (!alive()) throw new Error("cancelled");
      evals[i] = await evalPosition(engine, game.fens[i], i === n, cfg);
      // Stop once the game is long decided.
      if (i > START && Math.abs(evals[i]) >= 1500 && Math.abs(evals[i - 1]) >= 1500 &&
          Math.sign(evals[i]) === Math.sign(evals[i - 1])) break;
    }

    const mine = game.me === "white" ? "w" : "b";
    const sgn = mine === "w" ? 1 : -1;
    const accs = [];
    const brilliants = [];

    for (let j = START; j < n; j++) {
      const m = game.moves[j];
      if (m.color !== mine || evals[j] == null || evals[j + 1] == null) continue;
      const wb = winPct(sgn * evals[j]);
      const wa = winPct(sgn * evals[j + 1]);
      accs.push(moveAccuracy(wb, wa));

      const quietEnough = wb - wa <= 2;      // the move is (nearly) the engine's choice
      const notCrushing = wb < 85;           // there was something to find
      const notLost = wb >= 30 && wa >= 45;  // and it works
      if (j >= 8 && m.piece !== "p" && m.piece !== "k" && quietEnough && notCrushing && notLost) {
        const deficit = sacrificeDeficit(game.fens[j], m, mine);
        if (deficit >= 2) {
          brilliants.push({
            moveNo: Math.floor(j / 2) + 1, san: m.san, from: m.from, to: m.to,
            fenAfter: game.fens[j + 1], deficit,
            wb: Math.round(wb), wa: Math.round(wa),
          });
        }
      }
    }

    const accuracy = accs.length >= 10 ? accs.reduce((a, b) => a + b, 0) / accs.length : null;
    return { accuracy, brilliants, analyzed: accs.length };
  };
})();
                                                                                                                        
