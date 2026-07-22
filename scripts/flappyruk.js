const MODULE_ID = "flappyruk";
const TOKEN_VIDEO_RE = /\.(webm|mp4|m4v|ogv|ogg)(?:[?#]|$)/i;
const BASE_SCROLL = 160;
const GRAVITY = 1200;
const FLAP = -350;
const PIPE_W = 70;
const BASE_INTERVAL = 1500;
const DRAW_W = 56;
const DRAW_H = 56;
const DRAW_OX = 10;
const DRAW_OY = -9;

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

class FlappyRukApp extends HandlebarsApplicationMixin(ApplicationV2) {

  static DEFAULT_OPTIONS = {
    id: "flappyruk-app",
    classes: ["flappyruk-app"],
    tag: "div",
    window: {
      title: "FLAPPYRUK.Title",
      icon: "fas fa-crow",
      resizable: true,
      minimizable: true
    },
    position: {
      width: 560,
      height: 900
    },
    actions: {
      startGame: FlappyRukApp.#onStartGame,
      clearLeaderboard: FlappyRukApp.#onClearLeaderboard
    }
  };

  static PARTS = {
    main: {
      template: "modules/flappyruk/templates/app.hbs"
    }
  };

  #gameStarted = false;
  #onLB = null;
  #onClearBest = null;
  #roundToken = null;

  #stage = null;
  #canvas = null;
  #ctx = null;
  #scoreEl = null;
  #msg = null;
  #bgm = null;
  #pointerHandler = null;
  #raf = null;
  #fadeTimer = null;
  #returnTimer = null;

  #state = "idle";
  #score = 0;
  #best = 0;
  #t = 0;
  #timeAlive = 0;
  #pipeGap = 170;
  #groundY = 560;
  #spawnTimer = 0;
  #lastTime = 0;
  #bird = null;
  #pipes = [];

  #tokenMedia = null;
  #tokenLoaded = false;
  #tokenLoadId = 0;

  async _prepareContext(options) {
    return {
      isGM: game.user.isGM,
      gameStarted: this.#gameStarted,
      leaderboard: _safeGetLeaderboard(),
      musicVolume: this.#getVolume()
    };
  }

  _onRender(context, options) {
    if (this.#onLB) Hooks.off("flappyruk:leaderboardUpdated", this.#onLB);
    if (this.#onClearBest) Hooks.off("flappyruk:clearBestScore", this.#onClearBest);

    this.#renderLeaderboard();

    this.#onLB = () => this.#renderLeaderboard();
    Hooks.on("flappyruk:leaderboardUpdated", this.#onLB);

    this.#onClearBest = () => {
      localStorage.removeItem("fr_best");
      this.#best = 0;
    };
    Hooks.on("flappyruk:clearBestScore", this.#onClearBest);

    const volumeSlider = this.element.querySelector(".volume-slider");
    volumeSlider?.addEventListener("pointerdown", (e) => e.stopPropagation());
    volumeSlider?.addEventListener("click", (e) => e.stopPropagation());
    volumeSlider?.addEventListener("input", (e) => {
      const vol = Math.max(0, Math.min(1, parseFloat(e.target.value) || 0));
      localStorage.setItem("fr_vol", vol);
      if (!this.#bgm) return;
      if (this.#state === "running") this.#fadeBgmTo(vol, 200);
      else this.#bgm.volume = vol;
    });

    if (this.#gameStarted) {
      requestAnimationFrame(() => this.#initializeGame());
    } else {
      this.#teardownGame();
    }
  }

  _onClose(options) {
    if (this.#onLB) Hooks.off("flappyruk:leaderboardUpdated", this.#onLB);
    if (this.#onClearBest) Hooks.off("flappyruk:clearBestScore", this.#onClearBest);
    this.#teardownGame();
    this.#roundToken = null;
  }

  static #onStartGame(event, target) {
    const roundToken = _getSelectedTokenData();
    if (!roundToken) {
      ui.notifications.warn(game.i18n.localize("FLAPPYRUK.SelectToken"));
      return;
    }

    this.#roundToken = roundToken;
    this.#gameStarted = true;
    this.render({ parts: ["main"] });
  }

  static async #onClearLeaderboard(event, target) {
    if (!game.user.isGM) {
      ui.notifications.warn(game.i18n.localize("FLAPPYRUK.GMOnly"));
      return;
    }

    const confirm = await foundry.applications.api.DialogV2.confirm({
      window: {
        title: game.i18n.localize("FLAPPYRUK.ConfirmClearTitle")
      },
      content: `<p>${game.i18n.localize("FLAPPYRUK.ConfirmClear")}</p>`,
      yes: {
        label: game.i18n.localize("FLAPPYRUK.Delete"),
        icon: "fas fa-trash"
      },
      no: {
        label: game.i18n.localize("FLAPPYRUK.Cancel"),
        icon: "fas fa-times"
      },
      rejectClose: false
    });

    if (confirm) {
      await game.settings.set("flappyruk", "leaderboard", []);
      await _deletePendingScoreMessages();
      game.socket.emit("module.flappyruk", { type: "leaderboardUpdated" });
      Hooks.callAll("flappyruk:leaderboardUpdated");

      game.socket.emit("module.flappyruk", { type: "clearBestScore" });
      Hooks.callAll("flappyruk:clearBestScore");

      ui.notifications.info(game.i18n.localize("FLAPPYRUK.LeaderboardCleared"));
    }
  }

  #getVolume() {
    return parseFloat(localStorage.getItem("fr_vol") ?? "0.25");
  }

  #initializeGame() {
    const stage = this.element.querySelector("#fruk-stage");
    const canvasEl = this.element.querySelector("#fruk-game");
    if (!stage || !canvasEl || !this.#roundToken) return;
    if (this.#canvas === canvasEl) return;

    this.#teardownGame();

    this.#stage = stage;
    this.#canvas = canvasEl;
    this.#ctx = canvasEl.getContext("2d");
    this.#scoreEl = this.element.querySelector("#fruk-score");
    this.#msg = this.element.querySelector("#fruk-msg");
    this.#bgm = this.element.querySelector("#fruk-bgm");
    this.#ctx.imageSmoothingEnabled = false;

    this.#best = +localStorage.getItem("fr_best") || 0;
    this.#pipeGap = Math.max(170, Math.floor(this.#canvas.height * 0.30));
    this.#groundY = this.#canvas.height - 80;
    this.#resetGame();
    this.#setTokenSource(this.#roundToken.tokenUrl || this.#roundToken.img);

    this.#pointerHandler = (event) => {
      if (event.isPrimary === false || event.button !== 0) return;
      event.preventDefault();
      if (this.#state === "dead") return;
      this.#flap();
    };
    this.#stage.addEventListener("pointerdown", this.#pointerHandler);

    this.#lastTime = performance.now();
    this.#raf = requestAnimationFrame((now) => this.#loop(now));
  }

  #teardownGame() {
    if (this.#raf) cancelAnimationFrame(this.#raf);
    if (this.#fadeTimer) clearInterval(this.#fadeTimer);
    if (this.#returnTimer) clearTimeout(this.#returnTimer);
    if (this.#stage && this.#pointerHandler) {
      this.#stage.removeEventListener("pointerdown", this.#pointerHandler);
    }

    try { if (this.#bgm && !this.#bgm.paused) this.#bgm.pause(); } catch (e) {}
    try { if (this.#bgm) this.#bgm.currentTime = 0; } catch (e) {}
    try { this.#tokenMedia?.pause?.(); } catch (e) {}

    this.#stage = null;
    this.#canvas = null;
    this.#ctx = null;
    this.#scoreEl = null;
    this.#msg = null;
    this.#bgm = null;
    this.#pointerHandler = null;
    this.#raf = null;
    this.#fadeTimer = null;
    this.#returnTimer = null;
    this.#tokenMedia = null;
    this.#tokenLoaded = false;
    this.#state = "idle";
  }

  #resetGame() {
    this.#state = "idle";
    this.#score = 0;
    this.#t = 0;
    this.#timeAlive = 0;
    this.#spawnTimer = 0;
    this.#pipes = [];
    this.#bird = {
      x: 120,
      y: this.#canvas.height * 0.5,
      vy: 0,
      r: Math.floor(56 * 0.32),
      flapTimer: 0
    };
    if (this.#scoreEl) this.#scoreEl.textContent = this.#score;
    this.#hideMsg();
    try { if (this.#bgm && !this.#bgm.paused) this.#bgm.pause(); } catch (e) {}
    try { if (this.#bgm) this.#bgm.currentTime = 0; } catch (e) {}
  }

  #startRound() {
    this.#state = "running";
    this.#hideMsg();
    this.#lastTime = performance.now();
    this.#timeAlive = 0;
    if (!this.#bgm) return;
    this.#bgm.playbackRate = this.#speedFactor();
    this.#bgm.volume = 0;
    this.#bgm.play().catch(() => {});
    this.#fadeBgmTo(this.#getVolume(), 800);
  }

  #flap() {
    if (this.#state === "idle") this.#startRound();
    if (this.#state !== "running") return;
    this.#bird.vy = FLAP * this.#speedFactor() * 0.9;
    this.#bird.flapTimer = 0.12;
  }

  #gameOver() {
    if (this.#state === "dead") return;
    this.#state = "dead";
    this.#best = Math.max(this.#best, this.#score);
    localStorage.setItem("fr_best", this.#best);

    const score = this.#score;
    this.#buildPayload(score).then((payload) => this.#submitScore(payload));

    this.#showMsg(`Game Over<br>Punkte: ${score} - Beste: ${this.#best}`);
    this.#fadeBgmTo(0, 600);
    setTimeout(() => {
      try { this.#bgm?.pause(); } catch (e) {}
    }, 620);

    this.#returnTimer = setTimeout(() => {
      this.#gameStarted = false;
      this.#roundToken = null;
      this.#teardownGame();
      this.render({ parts: ["main"] });
    }, 2500);
  }

  #loop(now) {
    if (!this.#ctx || !this.#canvas || !this.#bird) return;

    const dt = Math.min(1 / 30, (now - this.#lastTime) / 1000);
    this.#lastTime = now;
    this.#t += dt;
    if (this.#state === "running") this.#timeAlive += dt;

    const sf = this.#speedFactor();
    if (this.#state === "running" && this.#bgm.playbackRate !== sf) this.#bgm.playbackRate = sf;
    if (this.#bird.flapTimer > 0) this.#bird.flapTimer -= dt;

    if (this.#state === "running") {
      this.#bird.vy += GRAVITY * dt * sf;
      this.#bird.y += this.#bird.vy * dt;
      if (this.#bird.y + this.#bird.r > this.#groundY) {
        this.#bird.y = this.#groundY - this.#bird.r;
        this.#gameOver();
      }
      if (this.#bird.y - this.#bird.r < 0) {
        this.#bird.y = this.#bird.r;
        this.#bird.vy = 0;
      }

      this.#spawnTimer += dt * 1000 * sf;
      const interval = BASE_INTERVAL / sf;
      if (this.#spawnTimer >= interval) {
        this.#spawnTimer = 0;
        this.#spawnPipe();
      }

      for (let i = this.#pipes.length - 1; i >= 0; i--) {
        const p = this.#pipes[i];
        p.x -= BASE_SCROLL * dt * sf;
        if (p.x + PIPE_W < -40) this.#pipes.splice(i, 1);
        if (!p.passed && p.x + PIPE_W < this.#bird.x - this.#bird.r) {
          p.passed = true;
          this.#score++;
          if (this.#scoreEl) this.#scoreEl.textContent = this.#score;
        }
      }

      for (const p of this.#pipes) {
        const bx = this.#bird.x - this.#bird.r;
        const by = this.#bird.y - this.#bird.r;
        const bw = this.#bird.r * 2;
        const bh = this.#bird.r * 2;
        if (_rectsOverlap(bx, by, bw, bh, p.x, 0, PIPE_W, p.y)) this.#gameOver();
        if (_rectsOverlap(bx, by, bw, bh, p.x, p.y + this.#pipeGap, PIPE_W, this.#groundY - (p.y + this.#pipeGap))) {
          this.#gameOver();
        }
      }
    }

    this.#ctx.clearRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#drawBackground();
    for (const p of this.#pipes) this.#drawPipe(p.x, p.y);
    this.#drawPlayerToken(this.#bird);

    this.#raf = requestAnimationFrame((next) => this.#loop(next));
  }

  #speedFactor() {
    if (this.#score < 20) return 1;
    const extra = Math.floor((this.#score - 20) / 10);
    return Math.min(2, 1 + extra * 0.05);
  }

  #spawnPipe() {
    const padding = 60;
    const sky = this.#groundY - this.#pipeGap - padding;
    const topH = padding + Math.random() * Math.max(20, sky);
    this.#pipes.push({ x: this.#canvas.width + 20, y: topH, passed: false });
  }

  #drawBackground() {
    const g = this.#ctx.createLinearGradient(0, 0, 0, this.#canvas.height);
    g.addColorStop(0, "#6c8fb0");
    g.addColorStop(1, "#2a3b4b");
    this.#ctx.fillStyle = g;
    this.#ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
    this.#ctx.fillStyle = "#79c257";
    this.#ctx.fillRect(0, this.#groundY, this.#canvas.width, this.#canvas.height - this.#groundY);
    this.#ctx.fillStyle = "#6ab14a";
    for (let i = 0; i < 5; i++) {
      const w = 180;
      const h = 80;
      const x = i * 140 - (this.#t * 40) % 140;
      this.#ctx.beginPath();
      this.#ctx.ellipse(x, this.#groundY, w, h, 0, Math.PI, 0);
      this.#ctx.fill();
    }
  }

  #drawPipe(x, topH) {
    this.#ctx.fillStyle = "#2e8b57";
    this.#ctx.fillRect(x, 0, PIPE_W, topH);
    const by = topH + this.#pipeGap;
    this.#ctx.fillRect(x, by, PIPE_W, this.#groundY - by);
    this.#ctx.strokeStyle = "#1e5c3a";
    this.#ctx.lineWidth = 4;
    this.#ctx.strokeRect(x + 2, 2, PIPE_W - 4, topH - 4);
    this.#ctx.strokeRect(x + 2, by + 2, PIPE_W - 4, this.#groundY - by - 4);
  }

  #drawPlayerToken(bird) {
    this.#ctx.save();
    this.#ctx.imageSmoothingEnabled = false;

    if (this.#tokenLoaded && this.#tokenMedia) {
      const bw = Math.floor(DRAW_W * 0.85);
      const bh = Math.floor(DRAW_H * 0.85);
      const bx = Math.floor(bird.x - bw / 2 + DRAW_OX);
      const by = Math.floor(bird.y - bh / 2 + DRAW_OY - 2);
      this.#ctx.drawImage(this.#tokenMedia, bx, by, bw, bh);

      const tphase = Math.sin(performance.now() / 120) * 0.5 + (bird.flapTimer > 0 ? 0.8 : 0);
      const leftX = bird.x - bw * 0.35 + DRAW_OX;
      const leftY = bird.y - 6 + DRAW_OY;
      const rightX = bird.x + bw * 0.35 + DRAW_OX;
      const rightY = bird.y - 6 + DRAW_OY;

      this.#ctx.fillStyle = "#ffffff";
      this.#ctx.strokeStyle = "#dddddd";
      this.#ctx.lineWidth = 1;

      this.#ctx.save();
      this.#ctx.translate(leftX, leftY);
      this.#ctx.rotate(-0.6 + tphase * 0.6);
      this.#ctx.beginPath();
      this.#ctx.ellipse(0, 0, 8, 4, 0, 0, Math.PI * 2);
      this.#ctx.fill();
      this.#ctx.stroke();
      this.#ctx.restore();

      this.#ctx.save();
      this.#ctx.translate(rightX, rightY);
      this.#ctx.rotate(0.6 - tphase * 0.6);
      this.#ctx.beginPath();
      this.#ctx.ellipse(0, 0, 8, 4, 0, 0, Math.PI * 2);
      this.#ctx.fill();
      this.#ctx.stroke();
      this.#ctx.restore();
    }

    this.#ctx.restore();
  }

  #setTokenSource(src) {
    const url = _normalizeTokenUrl(src);
    this.#tokenLoadId++;
    const loadId = this.#tokenLoadId;
    this.#tokenLoaded = false;
    this.#tokenMedia = null;
    if (!url) return;

    if (TOKEN_VIDEO_RE.test(url)) {
      const video = document.createElement("video");
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.autoplay = true;
      video.preload = "auto";

      const markLoaded = () => {
        if (loadId !== this.#tokenLoadId) return;
        this.#tokenMedia = video;
        this.#tokenLoaded = true;
        video.play().catch(() => {});
      };

      video.addEventListener("loadeddata", markLoaded, { once: true });
      video.addEventListener("canplay", markLoaded, { once: true });
      video.addEventListener("error", () => {
        if (loadId !== this.#tokenLoadId) return;
        console.warn("[flappyruk] Token failed to load", url);
      }, { once: true });
      video.src = url;
      video.load();
      video.play().catch(() => {});
      return;
    }

    const img = new Image();
    img.onload = () => {
      if (loadId !== this.#tokenLoadId) return;
      this.#tokenMedia = img;
      this.#tokenLoaded = true;
    };
    img.onerror = () => {
      if (loadId !== this.#tokenLoadId) return;
      console.warn("[flappyruk] Token failed to load", url);
    };
    img.src = url;
  }

  #fadeBgmTo(target, durMs) {
    try { if (this.#fadeTimer) clearInterval(this.#fadeTimer); } catch (e) {}
    if (!this.#bgm) return;
    const steps = 30;
    const iv = Math.max(16, Math.floor(durMs / steps));
    const start = this.#bgm.volume || 0;
    let i = 0;
    this.#fadeTimer = setInterval(() => {
      if (!this.#bgm) return;
      i++;
      const v = start + (target - start) * (i / steps);
      this.#bgm.volume = Math.max(0, Math.min(1, v));
      if (i >= steps) {
        clearInterval(this.#fadeTimer);
        this.#fadeTimer = null;
        if (this.#bgm) this.#bgm.volume = target;
      }
    }, iv);
  }

  #showMsg(html) {
    if (!this.#msg) return;
    this.#msg.innerHTML = html;
    this.#msg.style.display = "flex";
  }

  #hideMsg() {
    if (this.#msg) this.#msg.style.display = "none";
  }

  async #buildPayload(score) {
    const roundToken = this.#roundToken;
    const img = roundToken?.img ?? "icons/svg/mystery-man.svg";
    const name = roundToken?.name ?? game.user?.name ?? "Player";
    const actorId = roundToken?.actorId ?? null;
    return { img, name, actorId, score };
  }

  async #submitScore(payload) {
    const requestId = foundry.utils.randomID();

    if (game.user.isGM) {
      try {
        const current = game.settings.get("flappyruk", "leaderboard") ?? [];
        if (requestId && current.some(e => e.rid === requestId)) return;
        current.push({
          rid: requestId,
          actorId: payload.actorId ?? null,
          name: payload.name,
          img: payload.img,
          score: payload.score,
          ts: Date.now()
        });
        current.sort((a, b) => b.score - a.score);
        await game.settings.set("flappyruk", "leaderboard", current.slice(0, 15));
        game.socket.emit("module.flappyruk", { type: "leaderboardUpdated" });
        this.#renderLeaderboard();
      } catch (err) {
        console.error("[flappyruk] GM failed to store score", err);
      }
      return;
    }

    const waitAck = new Promise((resolve) => {
      const onAck = (d) => {
        if (d.requestId === requestId) {
          Hooks.off("flappyruk:ackSubmit", onAck);
          resolve(true);
        }
      };
      Hooks.on("flappyruk:ackSubmit", onAck);
      game.socket.emit("module.flappyruk", {
        type: "submitScore",
        payload,
        senderId: game.user.id,
        requestId
      });
      setTimeout(() => {
        Hooks.off("flappyruk:ackSubmit", onAck);
        resolve(false);
      }, 2500);
    });

    const ok = await waitAck;
    if (ok) return;

    try {
      await ChatMessage.create({
        speaker: { alias: "FlappyRuk" },
        content: `<span class="flappyruk-score-queue" style="display:none">score</span>`,
        flags: { flappyruk: { score: { payload, requestId } } }
      }, { chatBubble: false });
      Hooks.callAll("flappyruk:leaderboardUpdated");
    } catch (e) {
      console.error("[flappyruk] Chat fallback failed", e);
    }
  }

  #renderLeaderboard() {
    try {
      const list = this.element.querySelector("#fruk-leaderboard");
      if (!list) return;

      const data = _safeGetLeaderboard().slice(0, 3);
      const rows = data.map((e, idx) => {
        const safe = (String(e.name || ""))
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
        const img = e.img || "icons/svg/mystery-man.svg";
        return `<div class="cc-row">
          <div class="cc-rank">${idx + 1}</div>
          <img class="cc-avatar" src="${img}"/>
          <div class="cc-name">${safe}</div>
          <div class="cc-score">${e.score}</div>
        </div>`;
      }).join("") || `<div class="cc-empty">${game.i18n.localize("FLAPPYRUK.NoEntries")}</div>`;

      list.innerHTML = rows;
    } catch (e) {
      console.error("[flappyruk] render leaderboard failed", e);
    }
  }
}

/** Fallback getter that registers the leaderboard setting if missing. */
function _safeGetLeaderboard() {
  try {
    if (!game.settings.settings.has("flappyruk.leaderboard")) {
      game.settings.register("flappyruk", "leaderboard", {
        scope: "world",
        config: false,
        type: Array,
        default: []
      });
    }
    return _combineLeaderboards(game.settings.get("flappyruk", "leaderboard") ?? []);
  } catch (e) {
    console.error("[flappyruk] get leaderboard failed", e);
    return [];
  }
}

function _combineLeaderboards(stored) {
  const byKey = new Map();
  for (const entry of [...(stored ?? []), ..._getPendingScoreEntries()]) {
    const key = _scoreEntryKey(entry);
    if (!byKey.has(key)) byKey.set(key, entry);
  }
  return [...byKey.values()].sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0)).slice(0, 15);
}

function _getPendingScoreEntries() {
  return _getPendingScoreMessages().map((msg) => {
    const flag = msg.getFlag("flappyruk", "score");
    const payload = flag?.payload ?? {};
    const requestId = flag?.requestId ?? payload.rid ?? msg.id;
    return {
      rid: requestId,
      actorId: payload.actorId ?? null,
      name: payload.name,
      img: payload.img,
      score: payload.score,
      ts: payload.ts ?? msg.timestamp ?? Date.now()
    };
  });
}

function _getPendingScoreMessages() {
  const messages = game.messages?.contents ?? Array.from(game.messages?.values?.() ?? []);
  return messages.filter((msg) => msg.getFlag("flappyruk", "score"));
}

function _scoreEntryKey(entry) {
  return entry.rid ?? `${entry.actorId ?? ""}:${entry.name ?? ""}:${entry.score ?? 0}:${entry.ts ?? ""}`;
}

async function _deletePendingScoreMessages() {
  if (!game.user.isGM) return;
  for (const msg of _getPendingScoreMessages()) {
    await msg.delete?.();
  }
}

/** Return the single currently controlled token for the next round, or null. */
function _getSelectedTokenData() {
  const selected = canvas?.tokens?.controlled ?? [];
  if (selected.length !== 1) return null;

  const token = selected[0];
  const img = token?.document?.texture?.src;
  if (!img) return null;

  return {
    img,
    tokenUrl: _resolveTokenUrl(img),
    name: token.name ?? game.user?.name ?? "Player",
    actorId: token.actor?.id ?? null
  };
}

function _resolveTokenUrl(src) {
  const raw = String(src || "");
  if (!raw) return "";
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;

  try {
    const route = raw.startsWith("/")
      ? raw
      : foundry.utils.getRoute?.(raw) ?? `/${raw}`;
    return new URL(route, window.location.origin).href;
  } catch (e) {
    try {
      return new URL(raw, window.location.href).href;
    } catch (err) {
      console.warn("[flappyruk] Failed to resolve token URL", raw, err);
      return raw;
    }
  }
}

function _normalizeTokenUrl(src) {
  let url = String(src || "");
  if (!url) return "";
  if (!/^(https?:|data:|blob:|\/)/i.test(url)) url = `/${url}`;
  return url;
}

function _rectsOverlap(ax, ay, aw, ah, bx, by, bw, bh) {
  return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
}

// Make class available across ES modules
try {
  globalThis.FlappyRukApp = FlappyRukApp;
} catch (e) {}

// Expose API
Hooks.once("init", () => {
  const mod = game.modules.get("flappyruk");
  if (mod) {
    mod.api = Object.assign(mod.api ?? {}, {
      open: () => {
        const app = new FlappyRukApp();
        app.render(true);
        return app;
      }
    });
  }
});
