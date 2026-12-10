/* 在线番茄时钟 v1.0 — 计时状态机 + 持久化 + 提醒
 * 契约（与 design.md 一致）：
 *   配置键  pomodoro:config        -> {"focusMin":25,"breakMin":5}
 *   计数键  pomodoro:count:YYYY-MM-DD（本地自然日） -> 该日完成番茄数
 *   计时状态（剩余时间/阶段/暂停态）不持久化，刷新/重开回到 idle
 */
(function () {
  'use strict';

  var CONFIG_KEY = 'pomodoro:config';
  var COUNT_KEY_PREFIX = 'pomodoro:count:';
  var DEFAULT_CONFIG = { focusMin: 25, breakMin: 5 };
  var TICK_MS = 250;
  var TITLE_FLASH_MS = 8000;

  /* ---------- DOM ---------- */
  var els = {
    phaseLabel: document.getElementById('phase-label'),
    countLabel: document.getElementById('count-label'),
    timeDisplay: document.getElementById('time-display'),
    startBtn: document.getElementById('btn-start'),
    pauseBtn: document.getElementById('btn-pause'),
    resumeBtn: document.getElementById('btn-resume'),
    resetBtn: document.getElementById('btn-reset'),
    focusInput: document.getElementById('focus-min'),
    breakInput: document.getElementById('break-min'),
    saveConfigBtn: document.getElementById('btn-save-config'),
    skipBtn: document.getElementById('btn-skip')
  };

  /* ---------- 存储（localStorage 不可用时降级为内存，RK3） ---------- */
  var memoryStore = {};

  function storageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (e) {
      return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : null;
    }
  }

  function storageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (e) {
      memoryStore[key] = value;
    }
  }

  /* 本地自然日 YYYY-MM-DD（不用 toISOString，避免 UTC 偏移错日，RK4） */
  function localDateKey(d) {
    var y = d.getFullYear();
    var m = ('0' + (d.getMonth() + 1)).slice(-2);
    var day = ('0' + d.getDate()).slice(-2);
    return y + '-' + m + '-' + day;
  }

  function loadConfig() {
    var cfg = { focusMin: DEFAULT_CONFIG.focusMin, breakMin: DEFAULT_CONFIG.breakMin };
    var raw = storageGet(CONFIG_KEY);
    if (raw) {
      try {
        var parsed = JSON.parse(raw);
        if (isFinite(parsed.focusMin) && parsed.focusMin > 0) cfg.focusMin = parsed.focusMin;
        if (isFinite(parsed.breakMin) && parsed.breakMin > 0) cfg.breakMin = parsed.breakMin;
      } catch (e) { /* 损坏数据回退默认 */ }
    }
    return cfg;
  }

  function saveConfig(cfg) {
    storageSet(CONFIG_KEY, JSON.stringify(cfg));
  }

  function readTodayCount() {
    var raw = storageGet(COUNT_KEY_PREFIX + localDateKey(new Date()));
    var n = parseInt(raw, 10);
    return isNaN(n) ? 0 : n;
  }

  /* 专注自然结束 +1：按完成时刻所在本地自然日写入（R4/R5） */
  function incrementTodayCount() {
    var key = COUNT_KEY_PREFIX + localDateKey(new Date());
    var n = readTodayCount();
    storageSet(key, String(n + 1));
    return n + 1;
  }

  /* ---------- 计时状态机 ---------- */
  var config = loadConfig();

  var state = {
    phase: 'focus',     // focus | short-break
    runState: 'idle',   // idle | running | paused
    remainingMs: 0,
    endAt: 0,
    tickTimer: null
  };

  function phaseDurationMs() {
    return (state.phase === 'focus' ? config.focusMin : config.breakMin) * 60 * 1000;
  }

  function render() {
    var isFocus = state.phase === 'focus';
    els.phaseLabel.textContent = isFocus ? '专注' : '短休息';
    els.phaseLabel.className = 'phase-label' + (isFocus ? '' : ' break');
    els.countLabel.textContent = '今日番茄：' + readTodayCount();
    var total = Math.max(0, Math.ceil(state.remainingMs / 1000));
    var mm = String(Math.floor(total / 60)).padStart(2, '0');
    var ss = ('0' + (total % 60)).slice(-2);
    els.timeDisplay.textContent = mm + ':' + ss;
    els.startBtn.disabled = state.runState !== 'idle';
    els.pauseBtn.disabled = state.runState !== 'running';
    els.resumeBtn.disabled = state.runState !== 'paused';
    els.resetBtn.disabled = state.runState === 'idle';
    els.skipBtn.disabled = !(state.phase === 'short-break' && state.runState !== 'idle');
  }

  function stopTick() {
    if (state.tickTimer !== null) {
      clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  /* 时间戳法：running 时 endAt 固定，tick 仅重算剩余（防漂移） */
  function tick() {
    var remaining = state.endAt - Date.now();
    if (remaining <= 0) {
      onNaturalEnd();
    } else {
      state.remainingMs = remaining;
      render();
    }
  }

  function startTick() {
    stopTick();
    state.tickTimer = setInterval(tick, TICK_MS);
  }

  function startPhase(phase) {
    state.phase = phase;
    state.runState = 'running';
    state.remainingMs = phaseDurationMs();
    state.endAt = Date.now() + state.remainingMs;
    render();
    startTick();
  }

  function onNaturalEnd() {
    stopTick();
    var wasFocus = state.phase === 'focus';
    if (wasFocus) {
      incrementTodayCount(); /* 仅专注自然结束 +1 */
    }
    playChime();
    flashTitle();
    startPhase(wasFocus ? 'short-break' : 'focus'); /* 阶段结束自动开始下一阶段 */
  }

  function pause() {
    if (state.runState !== 'running') return;
    state.remainingMs = Math.max(0, state.endAt - Date.now());
    state.runState = 'paused';
    stopTick();
    render();
  }

  function resume() {
    if (state.runState !== 'paused') return;
    state.endAt = Date.now() + state.remainingMs;
    state.runState = 'running';
    render();
    startTick();
  }

  /* 重置：清空当前倒计时回初始状态；不影响当日番茄数（R3） */
  function reset() {
    stopTick();
    state.phase = 'focus';
    state.runState = 'idle';
    state.endAt = 0;
    state.remainingMs = phaseDurationMs();
    render();
  }

  /* 提前结束当前阶段：跳过剩余时间，直接进入下一阶段（静默，不播放提示音） */
  function skipPhase() {
    stopTick();
    var nextPhase = state.phase === 'short-break' ? 'focus' : 'short-break';
    startPhase(nextPhase);
  }

  /* ---------- 提醒：声音 + 标题闪烁（不使用 Notification API） ---------- */
  var audioCtx = null;

  function ensureAudio() {
    try {
      if (!audioCtx) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        audioCtx = new Ctx();
      }
    } catch (e) {
      audioCtx = null;
    }
  }

  function playChime() {
    try {
      ensureAudio();
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var t = audioCtx.currentTime;
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.65);
    } catch (e) { /* 声音失败不阻塞计时流程 */ }
  }

  var originalTitle = document.title;
  var flashTimer = null;
  var flashToggle = false;

  function stopFlash() {
    if (flashTimer !== null) {
      clearInterval(flashTimer);
      flashTimer = null;
    }
    document.title = originalTitle;
  }

  function flashTitle() {
    stopFlash();
    flashToggle = false;
    document.title = '🍅 阶段结束 — 点击查看';
    flashTimer = setInterval(function () {
      flashToggle = !flashToggle;
      document.title = flashToggle ? '⏰ ⏰ ⏰' : '🍅 阶段结束 — 点击查看';
    }, 600);
    setTimeout(stopFlash, TITLE_FLASH_MS); /* 8 秒后自动停止 */
  }

  /* ---------- 事件 ---------- */
  els.startBtn.addEventListener('click', function () {
    if (state.runState !== 'idle') return;
    ensureAudio(); /* 首次"开始"视为手势授权 */
    startPhase(state.phase);
  });
  els.pauseBtn.addEventListener('click', pause);
  els.resumeBtn.addEventListener('click', resume);
  els.resetBtn.addEventListener('click', reset);
  els.saveConfigBtn.addEventListener('click', saveConfigFromInputs);
  els.skipBtn.addEventListener('click', skipPhase);
  document.addEventListener('click', stopFlash); /* 点击页面即停止闪烁 */
  window.addEventListener('beforeunload', stopFlash);

  function saveConfigFromInputs() {
    var focusMin = parseFloat(els.focusInput.value);
    var breakMin = parseFloat(els.breakInput.value);
    if (!isFinite(focusMin) || focusMin <= 0 || !isFinite(breakMin) || breakMin <= 0) {
      window.alert('请输入大于 0 的分钟数');
      return;
    }
    config = { focusMin: focusMin, breakMin: breakMin };
    saveConfig(config);
    if (state.runState === 'idle') {
      state.remainingMs = phaseDurationMs();
      render();
    }
  }

  /* ---------- 初始化（计时状态不恢复，回到 idle） ---------- */
  els.focusInput.value = config.focusMin;
  els.breakInput.value = config.breakMin;
  state.remainingMs = phaseDurationMs();
  render();
})();
