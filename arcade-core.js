/* No 13th Floor Arcade core.
   Initials, records, points, leaderboard. Stored twice on this device:
   localStorage arcade.v1 and an IndexedDB mirror, plus an export code
   you can carry to another device. Cloud sync sits on top: initials
   plus a 4-digit PIN claim the profile, records post in the background,
   offline records queue and retry, and the global board merges in.
   Gameplay never waits on the network. */
(function () {
  "use strict";
  var LS_KEY = "arcade.v1";
  var WIN_POINTS = { hard: 300, normal: 200, easy: 100 };

  function emptyData() {
    return { version: 1, current: null, updatedAt: 0, players: {} };
  }
  function isObj(x) { return x !== null && typeof x === "object" && !Array.isArray(x); }
  function num(x) { return typeof x === "number" && isFinite(x) ? x : 0; }
  function validInitials(s) {
    return typeof s === "string" && /^[A-Z0-9]{3}$/.test(s.toUpperCase()) ? s.toUpperCase() : null;
  }
  function sanitizeGame(g) {
    if (!isObj(g)) return null;
    var out = {
      plays: Math.max(0, Math.floor(num(g.plays))),
      wins: Math.max(0, Math.floor(num(g.wins))),
      losses: Math.max(0, Math.floor(num(g.losses))),
      draws: Math.max(0, Math.floor(num(g.draws))),
      points: Math.max(0, Math.floor(num(g.points))),
      best: typeof g.best === "number" && isFinite(g.best) ? g.best : null,
      bestHigh: typeof g.bestHigh === "number" && isFinite(g.bestHigh) ? g.bestHigh
        : (typeof g.best === "number" && isFinite(g.best) ? g.best : null),
      bestLow: typeof g.bestLow === "number" && isFinite(g.bestLow) ? g.bestLow : null,
      lastResult: typeof g.lastResult === "string" ? g.lastResult.slice(0, 200) : null,
      lastAt: num(g.lastAt) || null
    };
    return out;
  }
  function sanitize(raw) {
    if (!isObj(raw) || !isObj(raw.players)) return null;
    var out = emptyData();
    out.updatedAt = num(raw.updatedAt);
    out.current = validInitials(raw.current);
    Object.keys(raw.players).forEach(function (key) {
      var ini = validInitials(key);
      var p = raw.players[key];
      if (!ini || !isObj(p)) return;
      var player = { created: num(p.created) || Date.now(), points: 0, games: {} };
      if (isObj(p.games)) {
        Object.keys(p.games).forEach(function (gid) {
          if (typeof gid !== "string" || !gid || gid.length > 64) return;
          var g = sanitizeGame(p.games[gid]);
          if (g) { player.games[gid] = g; player.points += g.points; }
        });
      }
      // Trust stored total only when it exceeds the summed games, so a
      // hand-carried code never loses points, and never double counts.
      player.points = Math.max(player.points, Math.floor(num(p.points)));
      out.players[ini] = player;
    });
    if (out.current && !out.players[out.current]) out.current = null;
    return out;
  }
  function hasPlayers(d) { return d && Object.keys(d.players).length > 0; }

  var data = emptyData();
  try {
    var fromLS = sanitize(JSON.parse(localStorage.getItem(LS_KEY) || "null"));
    if (fromLS) data = fromLS;
  } catch (e) { /* corrupt or blocked storage: start clean, IDB may rescue */ }

  /* IndexedDB mirror */
  var idb = null;
  function idbOpen() {
    return new Promise(function (resolve) {
      try {
        if (!window.indexedDB) return resolve(null);
        var req = indexedDB.open("arcade", 1);
        req.onupgradeneeded = function () { req.result.createObjectStore("kv"); };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { resolve(null); };
        req.onblocked = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }
  function idbGet() {
    return new Promise(function (resolve) {
      if (!idb) return resolve(null);
      try {
        var req = idb.transaction("kv", "readonly").objectStore("kv").get("v1");
        req.onsuccess = function () { resolve(sanitize(req.result)); };
        req.onerror = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  }
  function idbPut() {
    return new Promise(function (resolve) {
      if (!idb) return resolve(false);
      try {
        var tx = idb.transaction("kv", "readwrite");
        tx.objectStore("kv").put(JSON.parse(JSON.stringify(data)), "v1");
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { resolve(false); };
        tx.onabort = function () { resolve(false); };
      } catch (e) { resolve(false); }
    });
  }
  function saveLS() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(data)); } catch (e) { /* IDB still holds it */ }
  }
  function save() {
    data.updatedAt = Date.now();
    saveLS();
    return idbPut();
  }

  var ready = idbOpen().then(function (db) {
    idb = db;
    return idbGet();
  }).then(function (fromIDB) {
    if (fromIDB) {
      // Newest wins, but a valid copy always beats an empty one.
      var idbWins = hasPlayers(fromIDB) &&
        (!hasPlayers(data) || fromIDB.updatedAt > data.updatedAt);
      if (idbWins) { data = fromIDB; saveLS(); }
      else if (hasPlayers(data)) { return idbPut(); }
    } else if (hasPlayers(data)) {
      return idbPut();
    }
  }).catch(function () { /* mirror is best effort */ }).then(function () {
    // Background only: retry queued records, pull the global board.
    flushQueue().then(function () { return refreshGlobal(); })
      .catch(function () {});
  });

  function ensurePlayer(ini) {
    if (!data.players[ini]) {
      data.players[ini] = { created: Date.now(), points: 0, games: {} };
    }
    return data.players[ini];
  }

  function setPlayer(initials) {
    var ini = validInitials(typeof initials === "string" ? initials.trim() : initials);
    if (!ini) return false;
    ensurePlayer(ini);
    data.current = ini;
    save();
    return true;
  }
  function player() { return data.current; }

  function pointsFor(result, difficulty) {
    if (result === "win") return WIN_POINTS[difficulty] || 150;
    if (result === "draw") return 50;
    if (result === "loss") return 10;
    if (result === "solo") return 25;
    return 0;
  }

  function record(gameId, opts) {
    if (!data.current || typeof gameId !== "string" || !gameId) return false;
    opts = isObj(opts) ? opts : {};
    var result = ["win", "loss", "draw", "solo"].indexOf(opts.result) >= 0 ? opts.result : "solo";
    var difficulty = ["easy", "normal", "hard"].indexOf(opts.difficulty) >= 0 ? opts.difficulty : null;
    var p = ensurePlayer(data.current);
    var g = p.games[gameId] || (p.games[gameId] = {
      plays: 0, wins: 0, losses: 0, draws: 0, points: 0,
      best: null, bestHigh: null, bestLow: null, lastResult: null, lastAt: null
    });
    var earned = pointsFor(result, difficulty);
    g.plays += 1;
    if (result === "win") g.wins += 1;
    else if (result === "loss") g.losses += 1;
    else if (result === "draw") g.draws += 1;
    g.points += earned;
    p.points += earned;
    if (typeof opts.score === "number" && isFinite(opts.score)) {
      if (g.bestHigh === null || opts.score > g.bestHigh) g.bestHigh = opts.score;
      if (g.bestLow === null || opts.score < g.bestLow) g.bestLow = opts.score;
      g.best = g.bestHigh;
    }
    g.lastResult = typeof opts.detail === "string" && opts.detail
      ? opts.detail.slice(0, 200) : result;
    g.lastAt = Date.now();
    save();
    postRecord(data.current, gameId, result, difficulty,
      typeof opts.score === "number" && isFinite(opts.score) ? opts.score : null,
      g.lastResult);
    return earned;
  }

  function leaderboard() {
    return Object.keys(data.players).map(function (ini) {
      var p = data.players[ini];
      var wins = 0, plays = 0, gamesPlayed = 0;
      Object.keys(p.games).forEach(function (gid) {
        var g = p.games[gid];
        wins += g.wins; plays += g.plays;
        if (g.plays > 0) gamesPlayed += 1;
      });
      return { initials: ini, points: p.points, wins: wins, plays: plays, gamesPlayed: gamesPlayed };
    }).sort(function (a, b) {
      return b.points - a.points || b.wins - a.wins || a.initials.localeCompare(b.initials);
    });
  }

  function gameChampions() {
    var out = {};
    Object.keys(data.players).forEach(function (ini) {
      var games = data.players[ini].games;
      Object.keys(games).forEach(function (gid) {
        var g = games[gid];
        if (g.plays <= 0) return;
        var cur = out[gid];
        if (!cur || g.points > cur.points ||
            (g.points === cur.points && g.wins > cur.wins)) {
          out[gid] = { initials: ini, points: g.points, wins: g.wins, best: g.bestHigh };
        }
      });
    });
    return out;
  }

  function exportCode() {
    var json = JSON.stringify(data);
    return btoa(unescape(encodeURIComponent(json)));
  }

  function mergeGame(a, b) {
    // Keep the best of both copies, field by field.
    var out = {
      plays: Math.max(a.plays, b.plays),
      wins: Math.max(a.wins, b.wins),
      losses: Math.max(a.losses, b.losses),
      draws: Math.max(a.draws, b.draws),
      points: Math.max(a.points, b.points),
      bestHigh: a.bestHigh === null ? b.bestHigh
        : b.bestHigh === null ? a.bestHigh : Math.max(a.bestHigh, b.bestHigh),
      bestLow: a.bestLow === null ? b.bestLow
        : b.bestLow === null ? a.bestLow : Math.min(a.bestLow, b.bestLow),
      lastResult: (b.lastAt || 0) > (a.lastAt || 0) ? b.lastResult : a.lastResult,
      lastAt: Math.max(a.lastAt || 0, b.lastAt || 0) || null
    };
    out.best = out.bestHigh;
    return out;
  }

  function importCode(code) {
    if (typeof code !== "string" || !code.trim()) return false;
    var incoming;
    try {
      incoming = sanitize(JSON.parse(decodeURIComponent(escape(atob(code.trim())))));
    } catch (e) { return false; }
    if (!incoming || !hasPlayers(incoming)) return false;
    Object.keys(incoming.players).forEach(function (ini) {
      var src = incoming.players[ini];
      var dst = ensurePlayer(ini);
      dst.created = Math.min(dst.created, src.created);
      Object.keys(src.games).forEach(function (gid) {
        dst.games[gid] = dst.games[gid]
          ? mergeGame(dst.games[gid], src.games[gid])
          : src.games[gid];
      });
      var summed = 0;
      Object.keys(dst.games).forEach(function (gid) { summed += dst.games[gid].points; });
      dst.points = Math.max(summed, dst.points, src.points);
    });
    if (!data.current && incoming.current) data.current = incoming.current;
    save();
    return true;
  }

  /* ---------- Cloud sync (Cloudflare Worker) ---------- */
  var API = "https://arcade-sync.t3riah.workers.dev";
  var TOKENS_KEY = "arcade.tokens", QUEUE_KEY = "arcade.queue",
      GLOBAL_KEY = "arcade.global";
  var syncState = "local"; // local | synced | offline
  var globalCache = null;
  try { globalCache = JSON.parse(localStorage.getItem(GLOBAL_KEY) || "null"); }
  catch (e) { globalCache = null; }
  if (!isObj(globalCache)) globalCache = null;

  function lsGet(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key) || "null");
      return v === null ? fallback : v; } catch (e) { return fallback; }
  }
  function lsSet(key, v) {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {}
  }
  function tokens() { var t = lsGet(TOKENS_KEY, {}); return isObj(t) ? t : {}; }
  function tokenFor(ini) { var t = tokens()[ini];
    return typeof t === "string" && t ? t : null; }
  function queue() { var q = lsGet(QUEUE_KEY, []);
    return Array.isArray(q) ? q.filter(isObj) : []; }
  function setQueue(q) { lsSet(QUEUE_KEY, q.slice(-200)); }

  function api(path, opts) {
    opts = opts || {};
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 6000) : null;
    var init = { method: opts.method || "GET", headers: {} };
    if (ctrl) init.signal = ctrl.signal;
    if (opts.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.body);
    }
    if (opts.token) init.headers["Authorization"] = "Bearer " + opts.token;
    return fetch(API + path, init).then(function (r) {
      if (timer) clearTimeout(timer);
      return r.json().catch(function () { return {}; }).then(function (body) {
        return { ok: r.ok, status: r.status, body: body };
      });
    }, function (err) { if (timer) clearTimeout(timer); throw err; });
  }

  function mergeServerPlayer(sp) {
    if (!isObj(sp)) return;
    var ini = validInitials(sp.initials);
    if (!ini) return;
    var dst = ensurePlayer(ini);
    if (isObj(sp.games)) {
      Object.keys(sp.games).forEach(function (gid) {
        var g = sanitizeGame(sp.games[gid]);
        if (!g) return;
        dst.games[gid] = dst.games[gid] ? mergeGame(dst.games[gid], g) : g;
      });
    }
    var summed = 0;
    Object.keys(dst.games).forEach(function (gid) { summed += dst.games[gid].points; });
    dst.points = Math.max(summed, dst.points, Math.floor(num(sp.points)));
    save();
  }

  function postRecord(ini, gameId, result, difficulty, score, detail) {
    var entry = { initials: ini, gameId: gameId, result: result,
      difficulty: difficulty, score: score, detail: detail, at: Date.now() };
    var token = tokenFor(ini);
    if (!token) { // not claimed yet: /sync merge on claim carries the totals
      return;
    }
    api("/record", { method: "POST", token: token, body: {
      gameId: gameId, result: result, difficulty: difficulty,
      score: score, detail: detail } }).then(function (r) {
      if (r.ok) { syncState = "synced"; mergeServerPlayer(r.body.player); }
      else if (r.status === 401) { dropToken(ini); queuePush(entry); }
      else { syncState = "offline"; queuePush(entry); }
    }).catch(function () { syncState = "offline"; queuePush(entry); });
  }
  function queuePush(entry) { var q = queue(); q.push(entry); setQueue(q); }
  function dropToken(ini) { var t = tokens(); delete t[ini];
    lsSet(TOKENS_KEY, t); if (syncState === "synced") syncState = "local"; }

  function flushQueue() {
    var q = queue();
    if (!q.length) return Promise.resolve(true);
    var remaining = [], chain = Promise.resolve();
    q.forEach(function (entry) {
      chain = chain.then(function () {
        var token = tokenFor(entry.initials);
        if (!token) { remaining.push(entry); return; }
        return api("/record", { method: "POST", token: token, body: {
          gameId: entry.gameId, result: entry.result,
          difficulty: entry.difficulty, score: entry.score,
          detail: entry.detail } }).then(function (r) {
          if (r.ok) { syncState = "synced"; mergeServerPlayer(r.body.player); }
          else { if (r.status === 401) dropToken(entry.initials);
                 remaining.push(entry); }
        }).catch(function () { syncState = "offline"; remaining.push(entry); });
      });
    });
    return chain.then(function () {
      setQueue(remaining);
      return remaining.length === 0;
    });
  }

  function syncUp(ini) {
    var token = tokenFor(ini);
    if (!token || !data.players[ini]) return Promise.resolve(false);
    return api("/sync", { method: "POST", token: token,
      body: { games: data.players[ini].games } }).then(function (r) {
      if (r.ok) { syncState = "synced"; mergeServerPlayer(r.body.player);
        return true; }
      if (r.status === 401) dropToken(ini); else syncState = "offline";
      return false;
    }).catch(function () { syncState = "offline"; return false; });
  }

  function refreshGlobal() {
    return Promise.all([
      api("/leaderboard").catch(function () { return null; }),
      api("/champions").catch(function () { return null; })
    ]).then(function (rs) {
      if (rs[0] && rs[0].ok && Array.isArray(rs[0].body.leaderboard)) {
        globalCache = { at: Date.now(),
          leaderboard: rs[0].body.leaderboard,
          champions: rs[1] && rs[1].ok && isObj(rs[1].body.champions)
            ? rs[1].body.champions : (globalCache && globalCache.champions) || {} };
        lsSet(GLOBAL_KEY, globalCache);
        if (data.current && tokenFor(data.current)) syncState = "synced";
        return true;
      }
      if (data.current && tokenFor(data.current)) syncState = "offline";
      return false;
    });
  }

  function claim(initials, pin) {
    var ini = validInitials(typeof initials === "string" ? initials.trim() : initials);
    if (!ini) return Promise.resolve({ ok: false,
      error: "Initials must be 3 letters or numbers." });
    if (!/^[0-9]{4}$/.test(String(pin || "")))
      return Promise.resolve({ ok: false, error: "PIN must be 4 digits." });
    return api("/claim", { method: "POST",
      body: { initials: ini, pin: String(pin) } }).then(function (r) {
      if (r.status === 403) return { ok: false, status: 403,
        error: "Those initials are taken and that PIN does not match. " +
          "Try your PIN again, or pick different initials." };
      if (!r.ok || !r.body.token) return { ok: false, status: r.status,
        error: (r.body && r.body.error) || "Sign in failed. Try again." };
      var t = tokens(); t[ini] = r.body.token; lsSet(TOKENS_KEY, t);
      setPlayer(ini);
      mergeServerPlayer(r.body.player); // server records merge down
      syncState = "synced";
      // Flush queued records first, then merge local totals up, so a
      // queued record is never counted twice.
      return flushQueue().then(function (flushed) {
        return flushed ? syncUp(ini) : false;
      }).then(function () { return refreshGlobal(); })
        .then(function () { return { ok: true, created: !!r.body.created }; });
    }).catch(function () {
      // Offline: sign in on this device, records stay safe, claim again
      // with the same PIN when back online to sync.
      setPlayer(ini);
      syncState = "offline";
      return { ok: true, offline: true };
    });
  }

  function syncStatus() {
    var ini = data.current;
    var claimed = !!(ini && tokenFor(ini));
    return { state: claimed ? syncState : (syncState === "offline" && ini
        ? "offline" : "local"),
      claimed: claimed, queued: queue().length,
      global: !!globalCache };
  }


  window.Arcade = {
    player: player,
    setPlayer: setPlayer,
    record: record,
    data: function () { return JSON.parse(JSON.stringify(data)); },
    exportCode: exportCode,
    importCode: importCode,
    leaderboard: leaderboard,
    gameChampions: gameChampions,
    claim: claim,
    syncStatus: syncStatus,
    flushQueue: flushQueue,
    refreshGlobal: refreshGlobal,
    globalLeaderboard: function () {
      return globalCache && Array.isArray(globalCache.leaderboard)
        ? globalCache.leaderboard.slice() : null; },
    globalChampions: function () {
      return globalCache && isObj(globalCache.champions)
        ? globalCache.champions : null; },
    ready: ready
  };
})();
