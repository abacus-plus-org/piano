/* A+Piano: MIDI Input Test (slice 1) */
(function () {
  "use strict";

  var NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  var BLACK_PC = { 1: true, 3: true, 6: true, 8: true, 10: true };
  var DEFAULT_LOW = 48; // C3 in the C4 = 60 convention (two octaves, middle C centered)
  var DEFAULT_HIGH = 72; // C5
  // MIDI doesn't tell a page how many keys a keyboard has. These ranges come from
  // owners' reports at the keyboard's default octave; anything else is learned from
  // the notes played and remembered on this phone by device name.
  var ASSET_VERSION = (document.currentScript && (document.currentScript.src.split("v=")[1] || "")) || "";
  // Built-in fallback; data/keyboards.json replaces it once loaded.
  var KEYBOARDS = [
    { brand: "Miditech", model: "Garagekey Mini", keys: 37, keySize: "mini", low: 48, high: 84, nameMatch: "garage\\s*key\\s*mini" }
  ];
  // Fallback key-size profiles; data/key-proportions.json replaces them once loaded.
  var KEY_PROFILES = {
    "full-size": { whiteWidthMm: 23.5, whiteLengthMm: 150, blackWidthMm: 13.7, blackLengthMm: 95, octaveWidthMm: 164.5 },
    "mini": { whiteWidthMm: 20, whiteLengthMm: 80, blackWidthMm: 8.5, blackLengthMm: 50, octaveWidthMm: 140 },
    "slim": { whiteWidthMm: 20, whiteLengthMm: 90, blackWidthMm: 9, blackLengthMm: 57, octaveWidthMm: 146 }
  };
  var KEY_MODEL_PROPS = [];
  var previewProfile = null;
  // Where a keyboard's lowest key usually sits for a given key count, when only the
  // count is known. Physical layout is standard; the octave is a starting guess that
  // slides as soon as notes are played.
  var ESTIMATE_BY_KEYS = { 25: 48, 32: 53, 37: 48, 49: 36, 61: 36, 88: 21 };
  var RANGE_STORE_KEY = "aplus.deviceRanges.v1";
  var PANE_STORE_KEY = "aplus.pane.v1";
  var SOUND_STORE_KEY = "aplus.sound.v1";
  var DEFAULT_SOUND_VOLUME = 0.7;
  // Sound definitions live in data/sound.json (voices, mix profiles, drums, beats).
  // Empty until that file is applied; a failed load leaves them empty and is reported in Help.
  var SOUND_PROFILES = {};
  var DEFAULT_VOICE = "soft-piano";
  var SAMPLE_VOICE_ID = "sample";
  var SAMPLE_REF_NOTE = 60;
  var SAMPLE_MAX_MS = 5000;
  var SAMPLE_DB_NAME = "aplus.sample.v1";
  var SAMPLE_STORE_NAME = "samples";
  var SAMPLE_KEY = "main";
  var VOICE_IDS = [];
  var VOICE_PRESETS = {};
  var soundDataReady = false;
  var soundLoadError = "";
  var soundDataWait = window.__apSound || null;

  var PANE_IDS = ["stats", "log", "help"];
  var MAX_LOG = 50;
  var LATENCY_SAMPLES = 40;
  var MIDI_CHECK_TIMEOUT = 3000;

  var state = {
    access: null,
    visibleLow: DEFAULT_LOW,
    visibleHigh: DEFAULT_HIGH,
    homeLow: DEFAULT_LOW,
    homeHigh: DEFAULT_HIGH,
    rangeDevice: null,
    rangeFixed: false,
    rangeEstimated: false,
    octaveShift: 0,
    held: {},       // note -> { vel, sources: { midi: ch, touch: true } }
    sustained: {},  // notes held only by the pedal
    sustainOn: false,
    last: null,     // { note, vel, ch, name }
    seenLow: null,
    seenHigh: null,
    log: [],
    filterRealtime: true,
    pane: "stats",
    runningStatus: 0,
    latency: [],
    wakeLock: null,
    connecting: false
  };

  var els = {
    status: document.getElementById("status"),
    lastName: document.getElementById("last-name"),
    lastNum: document.getElementById("last-num"),
    lastVel: document.getElementById("last-vel"),
    lastCh: document.getElementById("last-ch"),
    heldCount: document.getElementById("held-count"),
    sustain: document.getElementById("sustain"),
    seenLow: document.getElementById("seen-low"),
    seenHigh: document.getElementById("seen-high"),
    latency: document.getElementById("latency"),
    rangeLabel: document.getElementById("range-label"),
    btnResetRange: document.getElementById("btn-reset-range"),
    kbScroll: document.getElementById("kb-scroll"),
    keyboard: document.getElementById("keyboard"),
    filterRt: document.getElementById("filter-rt"),
    btnClear: document.getElementById("btn-clear"),
    log: document.getElementById("log"),
    paneSwitch: document.getElementById("pane-switch"),
    paneStage: document.getElementById("pane-stage"),
    panelStats: document.getElementById("panel-stats"),
    panelLog: document.getElementById("panel-log"),
    panelHelp: document.getElementById("panel-help"),
    debugPanel: document.getElementById("debug-panel"),
    debugSummary: document.getElementById("debug-summary"),
    debugBody: document.getElementById("debug-body"),
    btnDebugScan: document.getElementById("btn-debug-scan"),
    btnDebugCopy: document.getElementById("btn-debug-copy"),
    soundControls: document.getElementById("sound-controls"),
    btnSound: document.getElementById("btn-sound"),
    soundVolume: document.getElementById("sound-volume")
  };

  function noteName(n) {
    if (n == null || n < 0 || n > 127) return "—";
    return NOTE_NAMES[n % 12] + (Math.floor(n / 12) - 1);
  }
  function isBlack(n) { return !!BLACK_PC[n % 12]; }

  function hexBytes(bytes) {
    var s = [];
    for (var i = 0; i < bytes.length; i++) {
      s.push(bytes[i].toString(16).toUpperCase().padStart(2, "0"));
    }
    return s.join(" ");
  }

  var statusRetry = false;
  var usbPending = ""; // Android app: a USB keyboard its MIDI service doesn't list; tapping Connect links it directly
  var bootDecided = false;
  var bootTimer = null;
  function markBootDecided() {
    bootDecided = true;
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  }
  function clearConnectAction() {
    els.status.removeAttribute("tabindex");
    els.status.removeAttribute("aria-label");
    els.status.setAttribute("role", "status");
  }
  function showConnect() {
    // The status box itself becomes the connect control; same slot, same height.
    document.body.classList.remove("blocked");
    statusRetry = false;
    clearConnectAction();
    var label = "Tap to connect " + (usbPending || "MIDI keyboard");
    els.status.className = "status is-connect";
    els.status.querySelector(".msg").textContent = label;
    els.status.setAttribute("role", "button");
    els.status.setAttribute("tabindex", "0");
    els.status.setAttribute("aria-label", label);
    els.status.style.cursor = "pointer";
    syncPlayMidi();
  }
  function isConnectAction() {
    return els.status.classList.contains("is-connect");
  }
  function setStatus(kind, html, retry) {
    // Any real news uses this same box (not a second button).
    statusRetry = !!retry;
    var className = "status" + (kind ? " is-" + kind : "") + (statusRetry ? " is-retry" : "");
    var msg = els.status.querySelector(".msg");
    var cursor = statusRetry ? "pointer" : "";
    // Re-setting the same HTML would rebuild the node and can flicker the
    // message (or restart the scan-link) during silent auto-detect polls.
    if (els.status.className === className && msg && msg.innerHTML === html) {
      els.status.style.cursor = cursor;
      syncPlayMidi();
      return;
    }
    clearConnectAction();
    els.status.className = className;
    msg.innerHTML = html;
    els.status.style.cursor = cursor;
    syncPlayMidi();
  }

  // Compact Play-sheet line, driven by the same status box (no separate MIDI path).
  function syncPlayMidi() {
    var msg = document.getElementById("play-midi-msg");
    var btn = document.getElementById("play-midi-connect");
    var src = els.status && els.status.querySelector(".msg");
    if (!msg || !btn || !src) return;
    if (isConnectAction()) {
      msg.textContent = usbPending ? usbPending + " found" : "No keyboard connected";
      btn.hidden = false;
    } else {
      msg.innerHTML = src.innerHTML;
      btn.hidden = !statusRetry;
    }
  }

  function midiSupported() {
    return typeof navigator.requestMIDIAccess === "function";
  }

  // In the A+Piano Android app, native MIDI arrives through window.AplusNative.
  // Present it as a minimal MIDIAccess so the browser code below runs unchanged.
  if (window.AplusNative) {
    var nativeAccess = { inputs: new Map(), onstatechange: null };
    // devices: [{id, name}] of every open keyboard; fires statechange per change.
    window.aplusMidiDevices = function (devices) {
      var ids = devices.map(function (d) { return String(d.id); });
      var changed = [];
      nativeAccess.inputs.forEach(function (port, id) {
        if (ids.indexOf(id) < 0) {
          port.state = "disconnected";
          nativeAccess.inputs.delete(id);
          changed.push(port);
        }
      });
      devices.forEach(function (d) {
        var id = String(d.id);
        if (nativeAccess.inputs.has(id)) return;
        var port = { id: id, name: d.name, type: "input", state: "connected", connection: "open", onmidimessage: null };
        nativeAccess.inputs.set(id, port);
        changed.push(port);
      });
      changed.forEach(function (port) {
        if (nativeAccess.onstatechange) nativeAccess.onstatechange({ port: port });
      });
      if (debugState.open) renderDebug(); // the app also calls this when only its own log changed
    };
    // The app found a USB keyboard that only a direct USB link can read ("" once linked or unplugged).
    window.aplusUsbPending = function (name) {
      usbPending = name || "";
      updateConnectionStatus();
    };
    window.aplusMidiMessage = function (id, bytes) {
      var port = nativeAccess.inputs.get(String(id));
      if (port && port.onmidimessage) port.onmidimessage({ data: bytes, target: port, timeStamp: performance.now() });
    };
    navigator.requestMIDIAccess = function () {
      try {
        window.aplusMidiDevices(JSON.parse(window.AplusNative.inputs()));
        if (window.AplusNative.usbPending) usbPending = window.AplusNative.usbPending();
      } catch (e) {
        return Promise.reject(e);
      }
      return Promise.resolve(nativeAccess);
    };
  }

  function isSecure() {
    return window.isSecureContext === true;
  }

  function unsupportedReason() {
    var ua = navigator.userAgent || "";
    var isiOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    var isAndroid = /Android/.test(ua);
    var isMac = /Macintosh|Mac OS X/.test(ua) && !isiOS;
    if (!midiSupported()) {
      // Every iPhone and iPad browser runs on Safari's engine, which has no MIDI.
      if (isiOS) return "iPhone and iPad can't use MIDI.<br>Use an Android device or a computer.";
      if (BROWSER_NAME === "Safari") return "Safari doesn't support MIDI.<br>Use another browser.";
      // A Chromium browser without MIDI is usually old or has it turned off.
      if (/^(Chrome|Edge|Brave|Opera|Vivaldi|Samsung Internet|Yandex)$/.test(BROWSER_NAME)) {
        return "MIDI isn't available in this version of " + BROWSER_NAME + ".<br>Update " + BROWSER_NAME + ", then reload this page.";
      }
      var who = BROWSER_NAME ? BROWSER_NAME + (isAndroid ? " for Android" : "") : "This browser";
      return who + " doesn't support MIDI.<br>" + (isAndroid ? "Use another browser on this device." : "Use another browser.");
    }
    if (!isSecure()) return "MIDI needs a secure (https) page.<br>Open this page at an https:// address.";
    return "This browser can't use MIDI.<br>Use another browser.";
  }


  /* ---------- keyboard drawing ---------- */

  function extendRangeTo(note) {
    var low = state.visibleLow;
    var high = state.visibleHigh;
    if (note < low) low = isBlack(note) ? note - 1 : note;
    if (note > high) high = isBlack(note) ? note + 1 : note;
    low = Math.max(0, low);
    high = Math.min(127, high);
    if (low !== state.visibleLow || high !== state.visibleHigh) {
      state.visibleLow = low;
      state.visibleHigh = high;
      buildKeyboard();
      return true;
    }
    return false;
  }

  function snapLow(n) { return isBlack(n) ? n - 1 : n; }
  function snapHigh(n) { return isBlack(n) ? n + 1 : n; }

  function loadRanges() {
    try { return JSON.parse(localStorage.getItem(RANGE_STORE_KEY)) || {}; } catch (e) { return {}; }
  }
  function saveRanges(r) {
    try { localStorage.setItem(RANGE_STORE_KEY, JSON.stringify(r)); } catch (e) {}
  }

  function loadKeyboards() {
    if (!window.fetch) return;
    var q = "?v=" + ASSET_VERSION;
    function asJson(res) { return res && res.ok ? res.json() : null; }
    Promise.all([
      fetch("data/keyboards.json" + q).then(asJson, function () { return null; }),
      fetch("data/key-proportions.json" + q).then(asJson, function () { return null; })
    ]).then(function (pair) {
      var list = pair[0], props = pair[1];
      if (Array.isArray(list) && list.length) KEYBOARDS = list;
      if (props && props.profiles) {
        ["full-size", "mini", "slim"].forEach(function (id) {
          var src = props.profiles[id];
          if (!src) return;
          KEY_PROFILES[id] = {
            whiteWidthMm: src.whiteWidthMm,
            whiteLengthMm: src.whiteLengthMm,
            blackWidthMm: src.blackWidthMm,
            blackLengthMm: src.blackLengthMm,
            octaveWidthMm: src.octaveWidthMm
          };
        });
      }
      if (props && Array.isArray(props.models)) KEY_MODEL_PROPS = props.models;
      // If a keyboard connected before the list arrived, size it again.
      if (state.rangeDevice) { var d = state.rangeDevice; state.rangeDevice = null; applyDeviceRange([d]); }
      else buildKeyboard();
    }).catch(function () {});
  }

  function modelPropsFor(kb) {
    if (!kb) return null;
    for (var i = 0; i < KEY_MODEL_PROPS.length; i++) {
      var m = KEY_MODEL_PROPS[i];
      if (m.brand === kb.brand && m.model === kb.model) return m;
    }
    return null;
  }

  function activeKeyboard() {
    if (previewProfile) return { keySize: previewProfile };
    return state.rangeDevice ? findKeyboard(state.rangeDevice) : null;
  }

  function mergedKeyData(kb) {
    var over = previewProfile ? null : modelPropsFor(kb);
    var profileId = previewProfile || (kb && kb.keySize) || (over && over.profile) || "mini";
    var base = KEY_PROFILES[profileId] || KEY_PROFILES["full-size"];
    var p = {
      whiteWidthMm: base.whiteWidthMm,
      whiteLengthMm: base.whiteLengthMm,
      blackWidthMm: base.blackWidthMm,
      blackLengthMm: base.blackLengthMm,
      octaveWidthMm: base.octaveWidthMm,
      profile: profileId
    };
    if (over) {
      var fields = ["whiteWidthMm", "whiteLengthMm", "blackWidthMm", "blackLengthMm", "octaveWidthMm"];
      for (var i = 0; i < fields.length; i++) {
        if (over[fields[i]] != null) p[fields[i]] = over[fields[i]];
      }
      if (over.profile) p.profile = over.profile;
    }
    return p;
  }

  // Ratios for drawing. When an octave span is known, white width is that span / 7
  // (the key pitch), which matches how flush on-screen keys are laid out.
  function keyProportions(kb) {
    var p = mergedKeyData(kb);
    var pitch = p.octaveWidthMm ? p.octaveWidthMm / 7 : p.whiteWidthMm;
    return {
      profile: p.profile,
      whiteAspect: p.whiteLengthMm / pitch,
      blackWidthRatio: p.blackWidthMm / pitch,
      blackLengthRatio: p.blackLengthMm / p.whiteLengthMm
    };
  }

  function findKeyboard(name) {
    if (!name) return null;
    for (var i = 0; i < KEYBOARDS.length; i++) {
      var k = KEYBOARDS[i];
      if (!k.nameMatch) continue;
      try { if (new RegExp(k.nameMatch, "i").test(name)) return k; } catch (e) {}
    }
    return null;
  }

  function knownRange(name) {
    var k = findKeyboard(name);
    if (!k) return null;
    if (k.low != null && k.high != null) return { low: k.low, high: k.high, keys: k.keys, estimated: false };
    if (k.keys && ESTIMATE_BY_KEYS[k.keys] != null) {
      var lo = ESTIMATE_BY_KEYS[k.keys];
      return { low: lo, high: lo + whiteSpan(lo, k.keys), keys: k.keys, estimated: true };
    }
    return null;
  }

  // Semitone span covered by a run of `keys` keys starting on `low`.
  function whiteSpan(low, keys) { return keys - 1; }

  // Range to show for a device: its known range, adjusted by anything learned on this phone.
  function deviceRange(name) {
    var r = knownRange(name);
    var learned = name ? loadRanges()[name] : null;
    state.rangeEstimated = !!(r && r.estimated);
    state.rangeFixed = !!(r && !r.estimated);
    if (learned && r && r.estimated && learned.high - learned.low <= r.high - r.low) {
      // Slide the estimated window by octaves until it covers what was played.
      while (learned.low < r.low) { r.low -= 12; r.high -= 12; }
      while (learned.high > r.high) { r.low += 12; r.high += 12; }
      // Lowest and highest keys both played: the range is no longer a guess.
      if (learned.high - learned.low === r.high - r.low) { state.rangeEstimated = false; state.rangeFixed = true; }
    } else if (learned && !(r && !r.estimated)) {
      // Known ranges come from manuals and stay put; learning only fills in the rest.
      r = r ? { low: Math.min(r.low, learned.low), high: Math.max(r.high, learned.high) } : { low: learned.low, high: learned.high };
    }
    if (!r) return null;
    // Too few notes learned yet: keep at least the default two octaves in view.
    if (r.high - r.low < 12) r = { low: Math.min(r.low, DEFAULT_LOW), high: Math.max(r.high, DEFAULT_HIGH) };
    return { low: snapLow(r.low), high: snapHigh(r.high) };
  }

  // Slide the view by whole octaves so `note` is visible, and track the offset.
  function shiftToInclude(note) {
    var k = 0;
    if (note > state.visibleHigh) k = Math.ceil((note - state.visibleHigh) / 12);
    else if (note < state.visibleLow) k = -Math.ceil((state.visibleLow - note) / 12);
    if (!k) return false;
    var low = state.visibleLow + 12 * k, high = state.visibleHigh + 12 * k;
    if (low < 0 || high > 127) return extendRangeTo(note);
    state.octaveShift += k;
    state.visibleLow = low;
    state.visibleHigh = high;
    buildKeyboard();
    return true;
  }

  function setHomeRange(low, high) {
    state.octaveShift = 0;
    state.homeLow = low;
    state.homeHigh = high;
    state.visibleLow = low;
    state.visibleHigh = high;
    buildKeyboard();
    updateRangeLabel();
  }

  // Called when the set of connected inputs changes.
  function applyDeviceRange(names) {
    var name = names.length ? names[0] : null;
    if (name === state.rangeDevice) return;
    state.rangeDevice = name;
    var r = name ? deviceRange(name) : null;
    if (r) setHomeRange(r.low, r.high);
    else setHomeRange(DEFAULT_LOW, DEFAULT_HIGH);
  }

  function learnNote(name, note) {
    if (!name) return;
    var all = loadRanges();
    var r = all[name];
    if (!r) r = all[name] = { low: note, high: note };
    else if (note >= r.low && note <= r.high) return;
    else { r.low = Math.min(r.low, note); r.high = Math.max(r.high, note); }
    saveRanges(all);
    if (state.rangeEstimated && name === state.rangeDevice) {
      var nr = deviceRange(name);
      if (nr && (nr.low !== state.homeLow || nr.high !== state.homeHigh)) { setHomeRange(nr.low, nr.high); return; }
    }
    updateRangeLabel();
  }

  function resetRange() {
    // Forget what this phone learned for the device and go back to its starting range.
    if (state.rangeDevice) {
      var all = loadRanges();
      delete all[state.rangeDevice];
      saveRanges(all);
    }
    var r = state.rangeDevice ? deviceRange(state.rangeDevice) : null;
    if (r) setHomeRange(r.low, r.high);
    else setHomeRange(DEFAULT_LOW, DEFAULT_HIGH);
  }

  function updateRangeLabel() {
    var n = state.visibleHigh - state.visibleLow + 1;
    els.rangeLabel.textContent = noteName(state.visibleLow) + "–" + noteName(state.visibleHigh) + " · " + n + " keys" +
      (state.rangeEstimated && state.visibleLow === state.homeLow && state.visibleHigh === state.homeHigh ? " (estimated)" : "") +
      (state.octaveShift ? " · Octave " + (state.octaveShift > 0 ? "+" : "−") + Math.abs(state.octaveShift) : "");
    var learned = state.rangeDevice && loadRanges()[state.rangeDevice];
    els.btnResetRange.disabled = !learned && state.visibleLow === state.homeLow && state.visibleHigh === state.homeHigh;
  }

  function displayedRange() {
    if (play && document.body.classList.contains("mode-play") && play.rangeLow != null && play.rangeHigh != null) {
      return { low: play.rangeLow, high: play.rangeHigh };
    }
    return { low: state.visibleLow, high: state.visibleHigh };
  }

  function whiteNotesInRange() {
    var out = [], r = displayedRange();
    for (var n = r.low; n <= r.high; n++) {
      if (!isBlack(n)) out.push(n);
    }
    return out;
  }

  // Play keys that fill availW and show keyH tall on screen. Keys filling the width
  // at the front edge show ratio * availW / count * cos(tilt) tall (the perspective
  // widening cancels out), so solve for the tilt, up to the max; past that, shorten
  // the keys. Never fewer or more keys, never narrower. Always at least PLAY_TILT_MIN_DEG so the
  // keys recede like seen from the bench; there the keys get a touch longer to keep the height.
  function playKeyFit(availW, whiteCount, keyH) {
    var unit = availW / Math.max(1, whiteCount);
    var flat = PLAY_KEY_RATIO * unit;
    var h = Math.max(0, Math.min(keyH, flat));
    var deg = Math.ceil(Math.acos(h / flat) * 1800 / Math.PI) / 10;
    if (deg >= PLAY_TILT_MIN_DEG && deg <= PLAY_TILT_MAX_DEG) return { tilt: deg, ratio: PLAY_KEY_RATIO };
    var t = deg < PLAY_TILT_MIN_DEG ? PLAY_TILT_MIN_DEG : PLAY_TILT_MAX_DEG;
    return { tilt: t, ratio: h / (unit * Math.cos(t * Math.PI / 180)) };
  }
  // Key height choices on screen: from a small strip up to flat full-width keys,
  // never more than PLAY_KEY_MAX of the screen.
  function playKeyHeightRange(availW, whiteCount, viewH) {
    var flat = PLAY_KEY_RATIO * availW / Math.max(1, whiteCount);
    var max = Math.min(flat, viewH * PLAY_KEY_MAX);
    var min = Math.min(max, Math.max(PLAY_KEY_MIN_PX, viewH * PLAY_KEY_MIN));
    return { min: min, max: max };
  }
  var playTiltDeg = 0;
  var playKeyH = { now: 0, min: 0, max: 0, view: 0, land: false, pad: 7 };
  var playFaceH = { now: PLAY_FACE_WHITE, min: PLAY_FACE_MIN, max: PLAY_FACE_WHITE, white: PLAY_FACE_WHITE, black: PLAY_FACE_BLACK };
  var playGeo = null;
  function placeKeyHeightHandle() {
    if (typeof syncKeyPropSliders === "function" && !playLiveProp) syncKeyPropSliders();
    var h = document.getElementById("key-height"), f = document.getElementById("key-face");
    if (!h) return;
    var k = playKeyH, pct = function (v) { return Math.round(v / k.view * 100); };
    var wrap = h.parentElement.getBoundingClientRect();
    var kb = els.keyboard.getBoundingClientRect();
    var top = kb.top - wrap.top;
    h.style.top = Math.round(top - h.offsetHeight - 2) + "px";
    h.setAttribute("aria-valuemin", String(pct(k.min)));
    h.setAttribute("aria-valuemax", String(pct(k.max)));
    h.setAttribute("aria-valuenow", String(pct(k.now)));
    h.setAttribute("aria-valuetext", pct(k.now) + "% of the screen");
    if (!f) return;
    // Center the front-edge handle on the top of the front face, kept on screen and below the back-edge handle.
    var edge = kb.bottom - wrap.top, ft = edge - f.offsetHeight / 2;
    var below = h.offsetTop + h.offsetHeight + 2;
    ft = Math.max(below, Math.min(ft, wrap.height - f.offsetHeight));
    f.style.top = Math.round(ft) + "px";
    f.setAttribute("aria-valuemin", String(Math.round(playFaceH.min)));
    f.setAttribute("aria-valuemax", String(Math.round(playFaceH.max)));
    f.setAttribute("aria-valuenow", String(Math.round(playFaceH.now)));
    f.setAttribute("aria-valuetext", Math.round(playFaceH.now) + " pixels");
  }
  function playKeyPref(land) {
    try {
      var v = JSON.parse(localStorage.getItem(KEY_HEIGHT_STORE_KEY) || "{}")[land ? "land" : "port"];
      return typeof v === "number" && v > 0 && v < 1 ? v : null;
    } catch (e) { return null; }
  }
  function playFacePref(land) {
    try {
      var v = JSON.parse(localStorage.getItem(KEY_FACE_STORE_KEY) || "{}")[land ? "land" : "port"];
      return typeof v === "number" && v >= PLAY_FACE_MIN && v < 1000 ? v : null;
    } catch (e) { return null; }
  }

  var pressNow = {};
  var pressAnim = {};
  var pressRaf = 0;
  var SVG_NS = "http://www.w3.org/2000/svg";

  function playWidthAt(geo, y) {
    // Perspective on the playing surface only; front faces drop straight down
    // (same width as the top front edge) so a tall face does not flare.
    if (y >= geo.yFront) return geo.wFront;
    var dy = geo.yFront - geo.yBack;
    if (!(dy > 0)) return geo.wFront;
    return geo.wBack + (geo.wFront - geo.wBack) * (y - geo.yBack) / dy;
  }
  function playX0(geo, y) {
    return (geo.viewW - playWidthAt(geo, y)) / 2;
  }
  function playWhiteX(geo, i, y) {
    return playX0(geo, y) + i * playWidthAt(geo, y) / geo.whiteCount;
  }
  function playBlackSpan(geo, boundary, y) {
    var mid = playWhiteX(geo, boundary, y);
    var bw = geo.blackRatio * (playWidthAt(geo, y) / geo.whiteCount);
    return { l: mid - bw / 2, r: mid + bw / 2, mid: mid, w: bw };
  }
  function playPts(list) {
    var s = "", i;
    for (i = 0; i < list.length; i += 2) {
      if (i) s += " ";
      s += list[i].toFixed(2) + "," + list[i + 1].toFixed(2);
    }
    return s;
  }
  function playKeyDrop(note, isBlack) {
    var cur = pressNow[note];
    if (cur != null) return cur;
    var h = state.held[note];
    if (!h) return 0;
    var face = isBlack ? (playGeo ? playGeo.bface : 4) : (playGeo ? playGeo.face : 3);
    return keyPressDrop(h.vel, face);
  }
  function playWhitePolys(geo, i, drop) {
    var yb = geo.yBack, yf = geo.yFront + Math.max(0, drop || 0), ye = geo.yBottom;
    if (yf > ye) yf = ye;
    var l0 = playWhiteX(geo, i, yb), r0 = playWhiteX(geo, i + 1, yb);
    var l1 = playWhiteX(geo, i, yf), r1 = playWhiteX(geo, i + 1, yf);
    var l2 = playWhiteX(geo, i, ye), r2 = playWhiteX(geo, i + 1, ye);
    return {
      top: playPts([l0, yb, r0, yb, r1, yf, l1, yf]),
      face: playPts([l1, yf, r1, yf, r2, ye, l2, ye]),
      edge: l1.toFixed(2) + "," + yf.toFixed(2) + " " + r1.toFixed(2) + "," + yf.toFixed(2),
      yFront: yf,
      cxTop: (l0 + r0 + l1 + r1) / 4,
      cyTop: (yb + yf) / 2,
      cxFace: (l1 + r1 + l2 + r2) / 4,
      cyFace: (yf + ye) / 2
    };
  }
  function playBlackPolys(geo, boundary, drop, half) {
    var yb = geo.yBack, yk = geo.yBlack, ye = geo.yBlack + geo.bface;
    var yf = yk + Math.max(0, drop || 0);
    if (yf > ye) yf = ye;
    var s0 = playBlackSpan(geo, boundary, yb);
    var s1 = playBlackSpan(geo, boundary, yf);
    var s2 = playBlackSpan(geo, boundary, ye);
    var l0 = s0.l, r0 = s0.r, l1 = s1.l, r1 = s1.r, l2 = s2.l, r2 = s2.r;
    if (half === "left") { l0 = s0.mid; l1 = s1.mid; l2 = s2.mid; }
    if (half === "right") { r0 = s0.mid; r1 = s1.mid; r2 = s2.mid; }
    return {
      top: playPts([l0, yb, r0, yb, r1, yf, l1, yf]),
      face: playPts([l1, yf, r1, yf, r2, ye, l2, ye]),
      edge: l1.toFixed(2) + "," + yf.toFixed(2) + " " + r1.toFixed(2) + "," + yf.toFixed(2),
      yFront: yf,
      cxTop: (l0 + r0 + l1 + r1) / 4,
      cyTop: (yb + yf) / 2,
      cxFace: (l1 + r1 + l2 + r2) / 4,
      cyFace: (yf + ye) / 2,
      wFront: Math.abs(r1 - l1)
    };
  }
  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG_NS, name), k;
    for (k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, attrs[k]);
    return el;
  }
  function svgGrad(id, x2, y2, stops) {
    var g = svgEl("linearGradient", { id: id, x1: "0", y1: "0", x2: String(x2), y2: String(y2) });
    var i, s;
    for (i = 0; i < stops.length; i++) {
      s = svgEl("stop", { offset: stops[i][0], "stop-color": stops[i][1] });
      g.appendChild(s);
    }
    return g;
  }
  function playToScreen(geo, x, y) {
    var kb = els.keyboard.getBoundingClientRect();
    return { x: kb.left + (x / geo.viewW) * kb.width, y: kb.top + y };
  }
  function applyPlayKeyShape(g, polys) {
    var top = g.querySelector(".key-top"), face = g.querySelector(".key-face"), edge = g.querySelector(".key-edge");
    var lab = g.querySelector(".oct");
    if (top) top.setAttribute("points", polys.top);
    if (face) face.setAttribute("points", polys.face);
    if (edge) edge.setAttribute("points", polys.edge);
    if (lab) {
      lab.setAttribute("x", polys.cxTop.toFixed(2));
      lab.setAttribute("y", (polys.yFront - 8).toFixed(2));
    }
  }
  function playEaseOut(t) { return 1 - (1 - t) * (1 - t); }
  function tickPress(now) {
    if (!playGeo) { pressRaf = 0; return; }
    var running = false, note, a, t, v, el, black, polys, i, whites;
    for (note in pressAnim) {
      if (!Object.prototype.hasOwnProperty.call(pressAnim, note)) continue;
      a = pressAnim[note];
      t = a.dur <= 0 ? 1 : (now - a.t0) / a.dur;
      if (t >= 1) { v = a.to; delete pressAnim[note]; }
      else { v = a.from + (a.to - a.from) * playEaseOut(t); running = true; }
      pressNow[note] = v;
      el = keyEl(+note);
      if (!el || !playGeo) continue;
      black = el.classList.contains("black");
      if (black) {
        polys = playBlackPolys(playGeo, +el.getAttribute("data-boundary"), v, null);
      } else {
        whites = playGeo.whites;
        i = whites.indexOf(+note);
        if (i < 0) continue;
        polys = playWhitePolys(playGeo, i, v);
      }
      applyPlayKeyShape(el, polys);
      play3dApplyPress(+note, v);
    }
    if (play3dActive()) play3dRequestRender();
    if (running) pressRaf = requestAnimationFrame(tickPress);
    else pressRaf = 0;
  }
  function startPressAnim(note, target) {
    var cur = pressNow[note] || 0;
    if (Math.abs(cur - target) < 0.05) {
      pressNow[note] = target;
      delete pressAnim[note];
      return false;
    }
    pressAnim[note] = { from: cur, to: target, t0: performance.now(), dur: target >= cur ? 20 : 80 };
    return true;
  }

  var PLAY3D_DPR_CAP = 2;
  var PLAY3D_GAP = 0.055;
  var PLAY3D_WHITE_H = 0.72;
  var PLAY3D_BLACK_RISE = 0.5;
  var PLAY3D_MAX_DIP = 0.9;
  var PLAY3D_MAX_ANGLE = Math.atan(PLAY3D_MAX_DIP * 18 / 150);
  var play3d = null;

  function play3dWebGLOk() {
    try {
      var c = document.createElement("canvas");
      return !!(c.getContext("webgl2") || c.getContext("webgl") || c.getContext("experimental-webgl"));
    } catch (e) { return false; }
  }
  // 3D keyboard is parked: keep the code, do not load or run it.
  var PLAY_3D = false;
  function play3dSupported() {
    if (!PLAY_3D) return false;
    return typeof THREE !== "undefined" && THREE.WebGLRenderer && play3dWebGLOk() && !(play3d && play3d.failed);
  }
  function play3dActive() { return !!(play3d && play3d.ready && play3d.renderer); }

  function play3dDisposeKeys() {
    if (!play3d || !play3d.scene) return;
    var list = play3d.keyList || [];
    var i, o, j;
    for (i = 0; i < list.length; i++) {
      o = list[i];
      if (o.group && o.group.parent) o.group.parent.remove(o.group);
      if (o.mesh) {
        if (o.mesh.geometry && o.mesh.geometry.dispose) o.mesh.geometry.dispose();
        if (o.mesh.material && o.mesh.material.dispose) o.mesh.material.dispose();
      }
    }
    if (play3d.bed) {
      if (play3d.bed.parent) play3d.bed.parent.remove(play3d.bed);
      if (play3d.bed.geometry) play3d.bed.geometry.dispose();
      if (play3d.bed.material) play3d.bed.material.dispose();
      play3d.bed = null;
    }
    if (play3d.extras) {
      for (j = 0; j < play3d.extras.length; j++) {
        o = play3d.extras[j];
        if (o.parent) o.parent.remove(o);
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      }
      play3d.extras = [];
    }
    play3d.keys = {};
    play3d.keyList = [];
    play3d.silhouettes = [];
  }

  function play3dDispose() {
    if (!play3d) return;
    play3d.ready = false;
    if (play3d.raf) { cancelAnimationFrame(play3d.raf); play3d.raf = 0; }
    play3dDisposeKeys();
    if (play3d.renderer) {
      try { play3d.renderer.dispose(); } catch (e) {}
      play3d.renderer = null;
    }
    if (play3d.canvas && play3d.canvas.parentNode) play3d.canvas.parentNode.removeChild(play3d.canvas);
    play3d = null;
  }

  function play3dRequestRender() {
    if (!play3dActive()) return;
    if (play3d.raf) return;
    play3d.raf = requestAnimationFrame(function () {
      play3d.raf = 0;
      play3dRender();
    });
  }

  function play3dRender() {
    if (!play3dActive()) return;
    if (play3d.focusNote != null) play3dApplyFill(play3d.focusNote);
    play3d.renderer.render(play3d.scene, play3d.camera);
    play3dDrawLabels();
  }

  function play3dDrawLabels() {
    var cv = play3d.labelCanvas, ctx, i, rec, p, r, dpr, w, h, name;
    if (!cv || !play3d.camera) return;
    r = play3d.canvas.getBoundingClientRect();
    dpr = play3d.dpr || 1;
    w = Math.max(1, Math.round(r.width * dpr));
    h = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    cv.style.width = r.width + "px";
    cv.style.height = r.height + "px";
    ctx = cv.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.font = "600 " + Math.round(11 * dpr) + "px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    for (i = 0; i < (play3d.keyList || []).length; i++) {
      rec = play3d.keyList[i];
      if (!rec || rec.black || rec.sil || rec.note % 12 !== 0) continue;
      p = play3dProject(play3dKx(rec.labelX), rec.labelY, rec.labelZ);
      if (!p) continue;
      name = noteName(rec.note);
      ctx.fillStyle = rec.el && rec.el.classList.contains("held") ? "#5a4030" : "rgba(90,70,50,0.72)";
      ctx.fillText(name, p.x * dpr, p.y * dpr - 6 * dpr);
    }
  }

  function play3dProject(x, y, z) {
    if (!play3dActive()) return null;
    var v = play3d._v || (play3d._v = new THREE.Vector3());
    var r = play3d.canvas.getBoundingClientRect();
    v.set(x, y, z).project(play3d.camera);
    if (!isFinite(v.x) || !isFinite(v.y)) return null;
    return { x: (v.x + 1) * 0.5 * r.width, y: (1 - v.y) * 0.5 * r.height, ndcZ: v.z,
      clientX: r.left + (v.x + 1) * 0.5 * r.width, clientY: r.top + (1 - v.y) * 0.5 * r.height };
  }

  function play3dColorFor(rec) {
    var el = rec.el, held = el && el.classList.contains("held");
    var next = el && el.classList.contains("next") && !held;
    var sus = el && el.classList.contains("sustained") && !held;
    var focus = play3d && play3d.focusNote === rec.note && !rec.sil;
    if (rec.black || rec.sil) {
      if (next) return 0x4a3824;
      if (held) return 0x0a0908;
      return rec.sil ? 0x161412 : 0x11100e;
    }
    if (next) return 0xf6dc9e;
    if (held) return 0xeee6d8;
    if (sus) return 0xf2e8d6;
    if (focus) return 0xfffbf4;
    return 0xfff8f0;
  }

  function play3dApplyFill(note) {
    if (!play3dActive()) return;
    var rec = play3d.keys[note];
    if (!rec || !rec.mesh) return;
    rec.mesh.material.color.setHex(play3dColorFor(rec));
    rec.mesh.material.emissive.setHex(rec.el && rec.el.classList.contains("next") && !rec.el.classList.contains("held") ? 0x3a2208 : 0x000000);
    rec.mesh.material.emissiveIntensity = rec.el && rec.el.classList.contains("next") && !rec.el.classList.contains("held") ? 0.18 : 0;
  }

  function play3dApplyPress(note, drop) {
    if (!play3dActive()) return;
    var rec = play3d.keys[note];
    if (!rec || rec.sil || !rec.group) return;
    var face = rec.black ? (playGeo ? playGeo.bface : 4) : (playGeo ? playGeo.face : 3);
    var depth = face > 0 ? Math.max(0, drop) / face : 0;
    if (depth > 1) depth = 1;
    rec.group.rotation.x = depth * PLAY3D_MAX_ANGLE;
  }

  function play3dHitTest(clientX, clientY) {
    if (!play3dActive()) {
      var el = document.elementFromPoint(clientX, clientY);
      var got = el && el.closest && el.closest("#keyboard .key");
      if (!got || got.classList.contains("key-silhouette")) return null;
      var n = +got.dataset.note;
      return isFinite(n) ? n : null;
    }
    var r = play3d.canvas.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return null;
    var ndc = play3d._ndc || (play3d._ndc = new THREE.Vector2());
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    play3d.raycaster.setFromCamera(ndc, play3d.camera);
    var hits = play3d.raycaster.intersectObjects(play3d.hitMeshes, false);
    var i, rec;
    for (i = 0; i < hits.length; i++) {
      rec = hits[i].object && hits[i].object.userData;
      if (rec && rec.playable && rec.note != null) return rec.note;
    }
    return null;
  }

  // Solve camera so back-top, front-top and front-bottom land on the handle lines
  // and the front of the keyboard fills the canvas width.
  function play3dSolveCamera(camera, cssW, cssH, world, keyH, face) {
    var thick = world.thick, len = world.len, halfW = world.halfW, blackH = world.blackH || (thick + 12);
    var v = new THREE.Vector3();
    var backY = 0.6; // 1px-ish inset so the black backs aren't clipped at the canvas edge
    function apply(cy, cz, pitch, fov) {
      camera.fov = fov;
      camera.aspect = cssW / Math.max(1, cssH);
      camera.near = 2;
      camera.far = 2500;
      camera.position.set(0, cy, cz);
      camera.rotation.order = "YXZ";
      camera.rotation.set(-pitch, 0, 0);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
    }
    function sy(x, y, z) {
      v.set(x, y, z).project(camera);
      return (1 - v.y) * 0.5 * cssH;
    }
    function sx(x, y, z) {
      v.set(x, y, z).project(camera);
      return (v.x + 1) * 0.5 * cssW;
    }
    function inFront(cy, cz, pitch) {
      var s = Math.sin(pitch), c = Math.cos(pitch);
      function depth(y, z) {
        var dy = y - cy, dz = z - cz;
        return dy * s + dz * c;
      }
      return depth(blackH, -len) < -1 && depth(thick, -len) < -1 && depth(thick, 0) < -1 && depth(0, 0) < -1;
    }
    function resid(cy, cz, pitch, fov) {
      if (!(cy > thick + 2) || !(cz > 4) || pitch <= 0.04 || pitch >= 1.45 || fov < 12 || fov > 85 || !inFront(cy, cz, pitch)) {
        return { bad: true, r: [1e6, 1e6, 1e6, 1e6], e: 1e12 };
      }
      apply(cy, cz, pitch, fov);
      var r = [
        sy(0, blackH, -len) - backY,
        sy(0, thick, 0) - keyH,
        sy(0, 0, 0) - (keyH + face),
        (sx(halfW, thick, 0) - sx(-halfW, thick, 0)) - (cssW - 1)
      ];
      if (!isFinite(r[0] + r[1] + r[2] + r[3])) return { bad: true, r: r, e: 1e12 };
      // Weight clipped backs and overflowing width much higher so nothing is cut off.
      var w0 = r[0] < 0 ? 80 : 6, w1 = 2, w2 = 2, w3 = r[3] > 0 ? 60 : 4;
      var e = w0 * r[0] * r[0] + w1 * r[1] * r[1] + w2 * r[2] * r[2] + w3 * r[3] * r[3];
      // Keep a seat-like view: an overhead camera can fake width but no longer looks like a piano.
      if (pitch > 1.05) e += 900 * (pitch - 1.05) * (pitch - 1.05);
      // Prefer a view from above the black tops (so we don't see undersides) without forbidding a close, low seat.
      if (cy < blackH + 2) e += 12 * (blackH + 2 - cy) * (blackH + 2 - cy);
      if (cz < 16) e += 4 * (16 - cz) * (16 - cz);
      return { bad: false, r: r, e: e };
    }
    function solve4(J, r) {
      // Solve J d = -r, J 4x4 row-major (16).
      var m = [], i, j, k, t, piv, swap, row;
      for (i = 0; i < 4; i++) {
        row = J.slice(i * 4, i * 4 + 4);
        row.push(-r[i]);
        m.push(row);
      }
      for (i = 0; i < 4; i++) {
        piv = i;
        for (j = i + 1; j < 4; j++) if (Math.abs(m[j][i]) > Math.abs(m[piv][i])) piv = j;
        if (Math.abs(m[piv][i]) < 1e-12) return null;
        if (piv !== i) { t = m[i]; m[i] = m[piv]; m[piv] = t; }
        t = m[i][i];
        for (k = i; k < 5; k++) m[i][k] /= t;
        for (j = 0; j < 4; j++) if (j !== i) {
          t = m[j][i];
          for (k = i; k < 5; k++) m[j][k] -= t * m[i][k];
        }
      }
      return [m[0][4], m[1][4], m[2][4], m[3][4]];
    }
    function refineN(params, n, fovFixed) {
      var cy = params[0], cz = params[1], pitch = params[2], fov = params[3];
      var cur = resid(cy, cz, pitch, fov), it, epsP = 3e-4, epsF = 0.08, epsC = Math.max(0.15, len * 0.002);
      var J, d, next, step, k, rcy, rcz, rp, rf;
      if (cur.bad) return cur;
      for (it = 0; it < 24; it++) {
        if (cur.e < 1e-3) break;
        rcy = resid(cy + epsC, cz, pitch, fov);
        rcz = resid(cy, cz + epsC, pitch, fov);
        rp = resid(cy, cz, pitch + epsP, fov);
        rf = fovFixed ? cur : resid(cy, cz, pitch, fov + epsF);
        if (rcy.bad || rcz.bad || rp.bad || rf.bad) break;
        J = [];
        for (k = 0; k < 4; k++) {
          if (n === 3) J.push((rcy.r[k] - cur.r[k]) / epsC, (rcz.r[k] - cur.r[k]) / epsC, (rp.r[k] - cur.r[k]) / epsP);
          else J.push((rcy.r[k] - cur.r[k]) / epsC, (rcz.r[k] - cur.r[k]) / epsC, (rp.r[k] - cur.r[k]) / epsP, (rf.r[k] - cur.r[k]) / epsF);
        }
        d = null;
        if (n === 3) {
          var JTJ = [0,0,0, 0,0,0, 0,0,0], JTr = [0,0,0], row, i, j, t, piv, M;
          for (k = 0; k < 4; k++) {
            row = J.slice(k * 3, k * 3 + 3);
            for (i = 0; i < 3; i++) {
              JTr[i] += row[i] * cur.r[k];
              for (j = 0; j < 3; j++) JTJ[i * 3 + j] += row[i] * row[j];
            }
          }
          M = [];
          for (i = 0; i < 3; i++) M.push([JTJ[i * 3], JTJ[i * 3 + 1], JTJ[i * 3 + 2], -JTr[i]]);
          for (i = 0; i < 3; i++) {
            piv = i;
            for (j = i + 1; j < 3; j++) if (Math.abs(M[j][i]) > Math.abs(M[piv][i])) piv = j;
            if (Math.abs(M[piv][i]) < 1e-14) { M = null; break; }
            if (piv !== i) { t = M[i]; M[i] = M[piv]; M[piv] = t; }
            t = M[i][i];
            for (k = i; k < 4; k++) M[i][k] /= t;
            for (j = 0; j < 3; j++) if (j !== i) {
              t = M[j][i];
              for (k = i; k < 4; k++) M[j][k] -= t * M[i][k];
            }
          }
          if (M) d = [M[0][3], M[1][3], M[2][3], 0];
        } else {
          d = solve4(J, cur.r);
        }
        if (!d) break;
        step = 1;
        next = cur;
        for (k = 0; k < 8; k++) {
          var trial = resid(cy + d[0] * step, cz + d[1] * step, pitch + d[2] * step, fov + d[3] * step);
          if (!trial.bad && trial.e < next.e) {
            next = trial;
            cy += d[0] * step; cz += d[1] * step; pitch += d[2] * step; fov += d[3] * step;
            break;
          }
          step *= 0.5;
        }
        if (next.e >= cur.e - 1e-8) break;
        cur = next;
      }
      cur.cy = cy; cur.cz = cz; cur.pitch = pitch; cur.fov = fov;
      return cur;
    }
    function refine(cy, cz, pitch, fov) { return refineN([cy, cz, pitch, fov], 4, false); }
    function pack(sol) {
      apply(sol.cy, sol.cz, sol.pitch, sol.fov);
      var back = sy(0, blackH, -len), front = sy(0, thick, 0), bot = sy(0, 0, 0);
      var l2 = sx(-halfW, thick, 0), r2 = sx(halfW, thick, 0);
      return {
        y: sol.cy, z: sol.cz, pitch: sol.pitch, fov: sol.fov, err: sol.e,
        backErr: back - backY, frontErr: front - keyH, bottomErr: bot - (keyH + face),
        widthErr: (r2 - l2) - (cssW - 1)
      };
    }
    var best = { e: 1e12, bad: true }, fi, pi, yi, zi, fov, pitch, cy, cz, got, i;
    var prev = play3d && play3d.lastFit;
    var fastFit = play3dFitMode === "fast" || !!(typeof playLayoutLock !== "undefined" && playLayoutLock);
    if (prev && isFinite(prev.y) && isFinite(prev.z) && isFinite(prev.pitch) && isFinite(prev.fov)) {
      got = refine(prev.y, prev.z, prev.pitch, prev.fov);
      if (!got.bad) best = got;
      if (!got.bad && got.e < (fastFit ? 6 : 0.8)) return pack(got);
      // Nearby FOVs from the last pose, cheap enough to try before a full sweep.
      var nearFov = [prev.fov - 6, prev.fov - 3, prev.fov + 3, prev.fov + 6, prev.fov + 10, prev.fov - 10];
      for (i = 0; i < nearFov.length; i++) {
        fov = Math.max(16, Math.min(80, nearFov[i]));
        got = refineN([prev.y, prev.z, prev.pitch, fov], 3, true);
        if (!got.bad && got.e < best.e) best = got;
        if (best.e < 0.8) break;
      }
      if (!best.bad && best.e < 0.8) {
        got = refine(best.cy, best.cz, best.pitch, best.fov);
        if (!got.bad && got.e <= best.e) best = got;
        return pack(best);
      }
      if (fastFit && !best.bad) return pack(best);
    }
    if (fastFit) {
      if (best.e < 1e12) return pack(best);
      // No usable prior pose: one cheap guess, then give up the long search so the drag stays live.
      got = refine(blackH + 40 + (1 - face / Math.max(1, keyH + face)) * 160, 80, 0.7, 32);
      if (!got.bad) return pack(got);
    }
    var faceRatio = face / Math.max(1, keyH + face);
    var guessPitch = Math.max(0.2, Math.min(1.2, 1.15 - faceRatio * 1.35));
    var guessCy = blackH + 30 + (1 - faceRatio) * 160;
    var guessCz = 50 + faceRatio * 280;
    var fovs = [26, 24, 28, 22, 30, 32, 20, 34, 36, 40, 44, 50, 56, 18, 16, 64, 72, 80, 38, 42, 48, 54, 60, 68, 76];
    if (face / Math.max(1, keyH) > 0.35) fovs = [36, 42, 48, 32, 54, 28, 60, 24, 68, 20, 72, 18, 80, 16].concat(fovs);
    if (cssW / Math.max(1, cssH) > 1.6) fovs = [50, 58, 44, 64, 38, 72, 32, 80, 26].concat(fovs);
    var poseStarts = [];
    for (pi = -3; pi <= 3; pi++) {
      pitch = Math.max(0.16, Math.min(1.25, guessPitch + pi * 0.12));
      for (yi = -3; yi <= 3; yi++) {
        cy = Math.max(blackH + 8, guessCy * Math.pow(1.28, yi));
        for (zi = -3; zi <= 3; zi++) {
          cz = Math.max(16, guessCz * Math.pow(1.32, zi));
          poseStarts.push([cy, cz, pitch]);
        }
      }
    }
    var extraP = [0.12, 0.22, 0.35, 0.5, 0.65, 0.8, 1.0], extraY = [thick + 6, blackH + 4, 50, 80, 120, 180, 260, 400, 560], extraZ = [20, 40, 70, 110, 180, 280, 420, 650];
    for (i = 0; i < extraP.length; i++) {
      for (yi = 0; yi < extraY.length; yi++) {
        for (zi = 0; zi < extraZ.length; zi++) poseStarts.push([extraY[yi], extraZ[zi], extraP[i]]);
      }
    }
    // Tall front faces need a close, low camera; a wide short frame needs more distance and FOV.
    if (face / Math.max(1, keyH) > 0.35) {
      var closeY = [blackH + 3, blackH + 10, blackH + 22, blackH + 40, blackH + 70];
      var closeZ = [18, 28, 40, 58, 80, 120, 170];
      var closeP = [0.12, 0.2, 0.3, 0.42, 0.55, 0.7];
      for (i = 0; i < closeP.length; i++)
        for (yi = 0; yi < closeY.length; yi++)
          for (zi = 0; zi < closeZ.length; zi++) poseStarts.push([closeY[yi], closeZ[zi], closeP[i]]);
    }
    if (cssW / Math.max(1, cssH) > 1.6) {
      var wideY = [60, 100, 160, 240, 360], wideZ = [80, 140, 220, 340, 520], wideP = [0.2, 0.35, 0.5, 0.7];
      for (i = 0; i < wideP.length; i++)
        for (yi = 0; yi < wideY.length; yi++)
          for (zi = 0; zi < wideZ.length; zi++) poseStarts.push([wideY[yi], wideZ[zi], wideP[i]]);
    }
    // Sweep FOV and fit the three Y-constraints; FOV is the remaining knob for width.
    for (fi = 0; fi < fovs.length; fi++) {
      fov = fovs[fi];
      var fovBest = { e: 1e12, bad: true };
      for (i = 0; i < poseStarts.length; i += (fovBest.e < 4 ? 7 : 1)) {
        got = refineN([poseStarts[i][0], poseStarts[i][1], poseStarts[i][2], fov], 3, true);
        if (!got.bad && got.e < fovBest.e) fovBest = got;
        if (fovBest.e < 0.15) break;
      }
      if (!fovBest.bad && fovBest.e < best.e) best = fovBest;
      if (best.e < 0.05) break;
    }
    if (best.e < 1e12) {
      got = refine(best.cy, best.cz, best.pitch, best.fov);
      if (!got.bad && got.e <= best.e) best = got;
    }
    apply(best.cy, best.cz, best.pitch, best.fov);
    var back = sy(0, blackH, -len), front = sy(0, thick, 0), bot = sy(0, 0, 0);
    var l2 = sx(-halfW, thick, 0), r2 = sx(halfW, thick, 0);
    return {
      y: best.cy, z: best.cz, pitch: best.pitch, fov: best.fov, err: best.e,
      backErr: back - backY, frontErr: front - keyH, bottomErr: bot - (keyH + face),
      widthErr: (r2 - l2) - (cssW - 1)
    };
  }

  /* On-screen glissando: a pointer that starts on a key can slide to others
     of the same color. The first attack is a tap; later notes are "glide"
     and do not count toward Wait-for-me or session stats. Fast jumps fill
     any skipped same-color keys with a brief on/off. */
  var keyPointers = {};
  var GLIDE_SKIP_MS = 40;
  var TOUCH_VEL = 80;

  function notesBetween(from, to, black) {
    if (from == null || to == null || from === to) return [];
    var step = to > from ? 1 : -1, out = [], n;
    for (n = from + step; n !== to; n += step) {
      if (n < 0 || n > 127) break;
      if (isBlack(n) === black) out.push(n);
    }
    return out;
  }

  function glideOn(note, vel) {
    noteOn(note, vel, 1, "glide");
    logMessage([0x90, note, vel], performance.now(), "glide");
  }
  function glideOff(note) {
    noteOff(note, 0, 1, "glide");
    logMessage([0x80, note, 0], performance.now(), "glide");
  }

  function scheduleGlideOff(st, note) {
    if (!st.skipOff) st.skipOff = {};
    if (st.skipOff[note]) clearTimeout(st.skipOff[note]);
    st.skipOff[note] = setTimeout(function () {
      delete st.skipOff[note];
      if (st.note === note) return;
      glideOff(note);
    }, GLIDE_SKIP_MS);
  }

  function keyPointerGlideTo(st, next) {
    if (next == null || isBlack(next) !== st.black || next === st.note) return;
    var src = st.glided ? "glide" : "touch";
    var skipped = notesBetween(st.note, next, st.black);
    var prev = st.note, i, n;
    noteOff(prev, 0, 1, src);
    logMessage([0x80, prev, 0], performance.now(), src);
    for (i = 0; i < skipped.length; i++) {
      n = skipped[i];
      glideOn(n, st.vel);
      scheduleGlideOff(st, n);
    }
    glideOn(next, st.vel);
    st.note = next;
    st.glided = true;
  }

  function keyPointerDown(e, captureEl, startNote) {
    if (e.button != null && e.button !== 0) return false;
    if (keyPointers[e.pointerId]) return false;
    var note = startNote != null ? startNote : play3dHitTest(e.clientX, e.clientY);
    if (note == null) return false;
    e.preventDefault();
    try { (captureEl || e.currentTarget).setPointerCapture(e.pointerId); } catch (err) {}
    keyPointers[e.pointerId] = { note: note, black: isBlack(note), vel: TOUCH_VEL, glided: false, skipOff: {} };
    noteOn(note, TOUCH_VEL, 1, "touch");
    logMessage([0x90, note, TOUCH_VEL], performance.now(), "touch");
    return true;
  }

  function keyPointerMove(e) {
    var st = keyPointers[e.pointerId];
    if (!st) return;
    e.preventDefault();
    var evs, i;
    try { evs = e.getCoalescedEvents && e.getCoalescedEvents(); } catch (err) { evs = null; }
    if (!evs || !evs.length) evs = [e];
    for (i = 0; i < evs.length; i++) {
      keyPointerGlideTo(st, play3dHitTest(evs[i].clientX, evs[i].clientY));
    }
  }

  function keyPointerUp(e) {
    var st = keyPointers[e.pointerId];
    if (!st) return;
    e.preventDefault();
    delete keyPointers[e.pointerId];
    if (st.skipOff) {
      Object.keys(st.skipOff).forEach(function (n) {
        clearTimeout(st.skipOff[n]);
        if (+n !== st.note) glideOff(+n);
      });
    }
    if (st.note != null) {
      var src = st.glided ? "glide" : "touch";
      noteOff(st.note, 0, 1, src);
      logMessage([0x80, st.note, 0], performance.now(), src);
    }
  }

  function play3dBindCanvas(canvas) {
    if (canvas._pf3dBound) return;
    canvas._pf3dBound = true;
    canvas.addEventListener("pointerdown", function (e) {
      if (!play3dActive()) return;
      keyPointerDown(e, canvas, null);
    });
    canvas.addEventListener("pointermove", keyPointerMove);
    canvas.addEventListener("pointerup", keyPointerUp);
    canvas.addEventListener("pointercancel", keyPointerUp);
  }

  function play3dBuild(kb, geo, opts) {
    var cssW = geo.viewW, cssH = geo.yBottom;
    var N = geo.whiteCount, whites = geo.whites, blackRatio = geo.blackRatio, blackLen = geo.blackLen;
    var whiteLen = PLAY3D_WHITE_LEN_MM;
    var widthRatio = play3dWidthRatio();
    var pitch = widthRatio * whiteLen;
    var gap = Math.min(1.2, Math.max(0.6, pitch * 0.045));
    var whiteW = Math.max(0.5, pitch - gap);
    var halfW = N * pitch / 2;
    var whiteH = PLAY3D_WHITE_H_MM;
    var blackLenRatio = play3dBlackLenRatio();
    var blackLenW = blackLenRatio * whiteLen;
    var blackW = (PLAY3D_BLACK_WID_MM / PLAY3D_WHITE_PITCH_MM) * pitch;
    var blackH = whiteH + PLAY3D_BLACK_RISE_MM;
    var world = { thick: whiteH, len: whiteLen, halfW: halfW, blackH: blackH, blackLen: blackLenW, pitch: pitch, widthRatio: widthRatio, blackLenRatio: blackLenRatio };
    geo.blackLen = blackLenRatio;
    var dpr = Math.min(window.devicePixelRatio || 1, PLAY3D_DPR_CAP);
    var canvas, label, renderer, scene, camera, i, n, rec, mesh, group, mat, geoBox, xCenter, x0;
    var range, whiteIndex, keysM;

    if (!play3d || !play3d.renderer) {
      canvas = document.createElement("canvas");
      canvas.className = "kb-3d-canvas";
      canvas.setAttribute("aria-hidden", "true");
      label = document.createElement("canvas");
      label.className = "kb-3d-labels";
      label.setAttribute("aria-hidden", "true");
      renderer = new THREE.WebGLRenderer({ canvas: canvas, antialias: true, alpha: true, powerPreference: "default" });
      renderer.setClearColor(0x000000, 0);
      scene = new THREE.Scene();
      camera = new THREE.PerspectiveCamera(36, cssW / Math.max(1, cssH), 0.08, 60);
      scene.add(new THREE.AmbientLight(0xfff8f0, 0.95));
      var keyLight = new THREE.DirectionalLight(0xfffaf2, 1.7);
      keyLight.position.set(-220, 420, 280);
      scene.add(keyLight);
      var fill = new THREE.DirectionalLight(0xeef3ff, 0.32);
      fill.position.set(260, 180, 200);
      scene.add(fill);
      var bounce = new THREE.DirectionalLight(0xffe8cc, 0.22);
      bounce.position.set(10, 80, -200);
      scene.add(bounce);
      play3d = {
        canvas: canvas, labelCanvas: label, renderer: renderer, scene: scene, camera: camera,
        raycaster: new THREE.Raycaster(), keys: {}, keyList: [], hitMeshes: [], silhouettes: [],
        extras: [], ready: false, raf: 0, pointers: {}, dpr: dpr, failed: false, lastFit: null,
        world: world, focusNote: null
      };
      play3d.rig = new THREE.Group();
      scene.add(play3d.rig);
      play3dBindCanvas(canvas);
      kb.addEventListener("focusin", function (e) {
        var k = e.target && e.target.closest && e.target.closest("#keyboard .key");
        play3d.focusNote = k && !k.classList.contains("key-silhouette") ? +k.dataset.note : null;
        play3dRequestRender();
      });
      kb.addEventListener("focusout", function () {
        setTimeout(function () {
          var a = document.activeElement;
          if (!a || !kb.contains(a) || !a.classList || !a.classList.contains("key")) {
            if (play3d) play3d.focusNote = null;
            play3dRequestRender();
          }
        }, 0);
      });
    } else {
      canvas = play3d.canvas;
      label = play3d.labelCanvas;
      renderer = play3d.renderer;
      scene = play3d.scene;
      camera = play3d.camera;
      play3dDisposeKeys();
      play3d.hitMeshes = [];
      play3d.world = world;
      if (!play3d.rig) { play3d.rig = new THREE.Group(); scene.add(play3d.rig); }
      play3d.rig.scale.set(1, 1, 1);
    }
    if (canvas.parentNode !== kb) kb.appendChild(canvas);
    if (label.parentNode !== kb) kb.appendChild(label);
    play3d.dpr = dpr;
    renderer.setPixelRatio(dpr);
    renderer.setSize(cssW, cssH, true);
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";
    label.style.width = cssW + "px";
    label.style.height = cssH + "px";

    // Light wood keybed and a front rail, so a pressed key doesn't open a dark notch.
    var bed = new THREE.Mesh(
      new THREE.BoxGeometry(N * pitch + 8, 8, whiteLen + 16),
      new THREE.MeshStandardMaterial({ color: 0xcbbba0, roughness: 0.78, metalness: 0.04 })
    );
    bed.position.set(0, -4, -whiteLen / 2 - 2);
    play3d.rig.add(bed);
    play3d.bed = bed;
    var rail = new THREE.Mesh(
      new THREE.BoxGeometry(N * pitch + 10, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0xbba888, roughness: 0.7, metalness: 0.05 })
    );
    rail.position.set(0, -3, 4);
    play3d.rig.add(rail);
    (play3d.extras || (play3d.extras = [])).push(rail);

    function makeMat(hex, rough, metal) {
      return new THREE.MeshStandardMaterial({
        color: hex, roughness: rough, metalness: metal == null ? 0.06 : metal, envMapIntensity: 0
      });
    }

    x0 = -halfW;
    function addKey(note, cls, isBlack, silSide, boundary) {
      var w, len, h, pivotZ, meshZ, meshY, meshX;
      var el = keyEl(note);
      if (isBlack) {
        w = silSide ? blackW / 2 : blackW;
        len = blackLenW;
        h = blackH;
        pivotZ = -whiteLen;
        meshZ = len / 2;
        meshY = h / 2;
        meshX = silSide === "left" ? w / 2 : (silSide === "right" ? -w / 2 : 0);
        xCenter = x0 + boundary * pitch;
      } else {
        w = whiteW;
        len = whiteLen;
        h = whiteH;
        pivotZ = -whiteLen;
        meshZ = len / 2;
        meshY = h / 2;
        meshX = 0;
        xCenter = x0 + (boundary + 0.5) * pitch;
      }
      group = new THREE.Group();
      group.position.set(xCenter, 0, pivotZ);
      geoBox = new THREE.BoxGeometry(w, h, len);
      mat = isBlack || silSide
        ? makeMat(0x11100e, 0.22, 0.22)
        : makeMat(0xfff8f0, 0.36, 0.04);
      mesh = new THREE.Mesh(geoBox, mat);
      mesh.position.set(meshX, meshY, meshZ);
      mesh.castShadow = false;
      rec = {
        note: note, black: !!isBlack, sil: !!silSide, side: silSide || null, boundary: boundary,
        group: group, mesh: mesh, el: el, playable: !silSide,
        x: xCenter, w: w, len: len, h: h,
        labelX: xCenter, labelY: whiteH + 0.6, labelZ: -8
      };
      mesh.userData = rec;
      group.add(mesh);
      play3d.rig.add(group);
      play3d.keys[note] = rec;
      play3d.keyList.push(rec);
      if (!silSide) play3d.hitMeshes.push(mesh);
      else play3d.silhouettes.push(rec);
      play3dApplyFill(note);
      play3dApplyPress(note, playKeyDrop(note, !!isBlack));
      return rec;
    }

    for (i = 0; i < whites.length; i++) addKey(whites[i], "white", false, null, i);
    range = displayedRange();
    whiteIndex = 0;
    for (n = range.low; n <= range.high; n++) {
      if (!isBlack(n)) { whiteIndex++; continue; }
      addKey(n, "black", true, null, whiteIndex);
    }
    keysM = playKeysMode();
    if (playKeyEdges(keysM)) {
      if (range.low - 1 >= 0 && isBlack(range.low - 1)) addKey(range.low - 1, "sil", true, "left", 0);
      if (range.high + 1 <= 127 && isBlack(range.high + 1)) addKey(range.high + 1, "sil", true, "right", N);
    }

    play3d.scaleX = 1;
    play3d.rig.scale.set(1, 1, 1);
    play3d.lastFit = play3dSolveCamera(camera, cssW, cssH, world, geo.keyH, geo.face);
    play3d.rig.updateMatrixWorld(true);
    play3dMeasure(geo, world);
    play3d.ready = true;
    play3dRender();
  }

  function play3dRefitView() {
    var geo = playGeo, keyH, face, pad, cssW, cssH, svg, prevMode;
    if (!geo || !playKeyH) return false;
    prevMode = play3dFitMode;
    play3dFitMode = "fast";
    keyH = playKeyH.now;
    face = playFaceH.now;
    pad = facePad(face);
    playKeyH.pad = pad;
    playFaceH.white = face;
    playFaceH.black = faceBlack(face, keyH);
    geo.keyH = keyH;
    geo.face = face;
    geo.bface = playFaceH.black;
    geo.pad = pad;
    geo.yFront = keyH;
    geo.yBottom = keyH + face;
    geo.yBlack = keyH * (geo.blackLen || play3dBlackLenRatio());
    playLayoutLock++;
    try {
      els.keyboard.style.height = Math.round(keyH) + "px";
      els.kbScroll.style.paddingBottom = pad + "px";
      svg = els.keyboard.querySelector("svg");
      if (svg) {
        svg.setAttribute("height", String(geo.yBottom));
        svg.setAttribute("viewBox", "0 0 " + geo.viewW.toFixed(2) + " " + geo.yBottom.toFixed(2));
      }
      if (play3dActive()) {
        cssW = geo.viewW;
        cssH = geo.yBottom;
        play3d.renderer.setSize(cssW, cssH, true);
        play3d.canvas.style.width = cssW + "px";
        play3d.canvas.style.height = cssH + "px";
        if (play3d.labelCanvas) {
          play3d.labelCanvas.style.width = cssW + "px";
          play3d.labelCanvas.style.height = cssH + "px";
        }
        play3d.camera.aspect = cssW / Math.max(1, cssH);
        play3d.lastFit = play3dSolveCamera(play3d.camera, cssW, cssH, play3d.world, keyH, face);
        play3d.rig.updateMatrixWorld(true);
        play3dMeasure(geo, play3d.world);
        play3dRender();
      }
      placeKeyHeightHandle();
      if (play && document.body.classList.contains("mode-play")) drawHighway();
    } finally {
      playLayoutLock--;
      play3dFitMode = prevMode;
    }
    return true;
  }

  function play3dRefreshWorld() {
    if (!play3dActive() || !playGeo) return false;
    var prevMode = play3dFitMode;
    play3dFitMode = "fast";
    playLayoutLock++;
    try {
      play3dBuild(els.keyboard, playGeo);
      placeKeyHeightHandle();
      if (play && document.body.classList.contains("mode-play")) drawHighway();
    } finally {
      playLayoutLock--;
      play3dFitMode = prevMode;
    }
    return true;
  }

  function play3dKx(x) { return x * (play3d && play3d.scaleX ? play3d.scaleX : 1); }
  function play3dMeasure(geo, world) {
    if (!play3d || !play3d.camera) return;
    var halfW = world.halfW, thick = world.thick, len = world.len;
    var bH = world.blackH || thick;
    var backL = play3dProject(play3dKx(-halfW), bH, -len);
    var backR = play3dProject(play3dKx(halfW), bH, -len);
    var frontL = play3dProject(play3dKx(-halfW), thick, 0);
    var frontR = play3dProject(play3dKx(halfW), thick, 0);
    var botL = play3dProject(play3dKx(-halfW), 0, 0);
    var botR = play3dProject(play3dKx(halfW), 0, 0);
    var blackFront = play3dProject(0, bH, -(len - world.blackLen));
    if (backL && backR) geo.wBack = Math.abs(backR.x - backL.x);
    if (frontL && frontR) geo.wFront = Math.abs(frontR.x - frontL.x);
    if (botL && botR) geo.wBottom = Math.abs(botR.x - botL.x);
    if (blackFront) geo.yBlack = blackFront.y;
    play3d.screenBack = {};
    var i, rec, l, rgt, c, fL, fR, tC, faceC;
    for (i = 0; i < (play3d.keyList || []).length; i++) {
      rec = play3d.keyList[i];
      l = play3dProject(play3dKx(rec.x - rec.w / 2), rec.black ? bH : thick, -len);
      rgt = play3dProject(play3dKx(rec.x + rec.w / 2), rec.black ? bH : thick, -len);
      c = play3dProject(play3dKx(rec.x), rec.black ? bH : thick, -len);
      if (c) play3d.screenBack[rec.note] = { x: c.x, l: l ? l.x : c.x, r: rgt ? rgt.x : c.x, clientX: c.clientX, clientY: c.clientY };
      rec.proj = rec.proj || {};
      rec.proj.back = c;
      rec.proj.top = play3dProject(play3dKx(rec.x), rec.h, rec.black ? -(len - rec.len / 2) : -len / 2);
      rec.proj.face = play3dProject(play3dKx(rec.x), rec.h / 2, rec.black ? -(len - rec.len) : 0);
      rec.proj.frontTop = play3dProject(play3dKx(rec.x), rec.h, rec.black ? -(len - rec.len) : 0);
    }
  }

  function play3dCameraInfo() {
    if (!play3dActive()) return null;
    var f = play3d.lastFit || {};
    return {
      y: f.y, z: f.z, pitch: f.pitch, pitchDeg: f.pitch * 180 / Math.PI, fov: f.fov,
      maxPressDeg: PLAY3D_MAX_ANGLE * 180 / Math.PI, dpr: play3d.dpr,
      backErr: f.backErr, frontErr: f.frontErr, bottomErr: f.bottomErr, widthErr: f.widthErr, err: f.err
    };
  }

  function play3dHandleMap() {
    if (!play3dActive() || !playGeo) return null;
    var geo = playGeo, world = play3d.world;
    var cssW = geo.viewW, cssH = geo.yBottom;
    var cam = new THREE.PerspectiveCamera(36, cssW / Math.max(1, cssH), 0.08, 60);
    var a = play3dSolveCamera(cam, cssW, cssH, world, geo.keyH, geo.face);
    var taller = Math.min(geo.face + 24, Math.max(geo.face + 8, (playFaceH && playFaceH.max) || geo.face + 24));
    var b = play3dSolveCamera(cam, cssW, cssH, world, geo.keyH, taller);
    // Restore the live camera after the scratch solves.
    if (play3d.lastFit) play3dSolveCamera(play3d.camera, cssW, cssH, world, geo.keyH, geo.face);
    return {
      faceA: geo.face, faceB: taller, yA: a.y, yB: b.y, pitchA: a.pitch, pitchB: b.pitch,
      lowerHandleLowersCamera: b.y < a.y - 0.02,
      a: a, b: b
    };
  }

  function play3dPressAngle(vel) { return keyPressDepth(vel) * PLAY3D_MAX_ANGLE; }

  function play3dGeometryOverlay(out) {
    if (!play3dActive() || !playGeo) return out;
    var kb = els.keyboard.getBoundingClientRect();
    var rec, n, top, face, back, drop;
    out.renderer = "3d";
    out.maxPressDeg = PLAY3D_MAX_ANGLE * 180 / Math.PI;
    for (n in play3d.keys) {
      if (!Object.prototype.hasOwnProperty.call(play3d.keys, n)) continue;
      rec = play3d.keys[n];
      if (rec.sil) continue;
      drop = playKeyDrop(+n, rec.black);
      // Reproject the current (possibly rotated) mesh front and top.
      // Sample points on the visible surface: white-key tops are sampled in front of
      // the black keys (mid-length sits under them). Black fronts are inset so the
      // ray hits the mesh, not the white in front of it.
      var localFrontTop = new THREE.Vector3(0, rec.h / 2, rec.len / 2 - 0.04);
      var localTop = rec.black
        ? new THREE.Vector3(0, rec.h / 2, 0)
        : new THREE.Vector3(0, rec.h / 2, rec.len * 0.31);
      var localBack = new THREE.Vector3(0, rec.h / 2, -rec.len / 2);
      var localFace = rec.black
        ? new THREE.Vector3(0, rec.h / 2 - 0.04, rec.len / 2 - 0.05)
        : new THREE.Vector3(0, 0.02, rec.len / 2 - 0.03);
      var ft = rec.mesh.localToWorld(localFrontTop.clone());
      var tp = rec.mesh.localToWorld(localTop.clone());
      var bk = rec.mesh.localToWorld(localBack.clone());
      var fc = rec.mesh.localToWorld(localFace.clone());
      function toScr(v) {
        var p = play3dProject(v.x, v.y, v.z);
        return p ? { x: p.clientX, y: p.clientY, px: p.x, py: p.y } : { x: 0, y: 0, px: 0, py: 0 };
      }
      var sTop = toScr(tp), sFace = toScr(fc), sBack = toScr(bk), sFront = toScr(ft);
      if (!out.keys[+n]) out.keys[+n] = { black: rec.black };
      var k = out.keys[+n];
      k.drop = drop;
      k.yFront = sFront.py;
      k.cxTop = sTop.px; k.cyTop = sTop.py;
      k.cxFace = sFace.px; k.cyFace = sFace.py;
      k.cxBack = sBack.px;
      k.screenTop = { x: sTop.x, y: sTop.y };
      k.screenFace = { x: sFace.x, y: sFace.y };
      k.screenBack = { x: sBack.x, y: sBack.y };
      if (rec.black) {
        var localBlackBack = new THREE.Vector3(0, rec.h / 2, -rec.len / 2 + Math.min(4, rec.len * 0.08));
        var bb = rec.mesh.localToWorld(localBlackBack.clone());
        var sBB = toScr(bb);
        k.screenBlackBack = { x: sBB.x, y: sBB.y };
      }
      if (rec.black) {
        var fl = rec.mesh.localToWorld(new THREE.Vector3(-rec.w / 2, rec.h / 2, rec.len / 2));
        var fr = rec.mesh.localToWorld(new THREE.Vector3(rec.w / 2, rec.h / 2, rec.len / 2));
        var pl = play3dProject(fl.x, fl.y, fl.z), pr = play3dProject(fr.x, fr.y, fr.z);
        k.wFront = pl && pr ? Math.abs(pr.x - pl.x) : rec.w;
        k.boundary = rec.boundary;
      }
    }
    out.silhouettes = (play3d.silhouettes || []).map(function (rec) {
      var fl = rec.mesh.localToWorld(new THREE.Vector3(-rec.w / 2, rec.h / 2, rec.len / 2));
      var fr = rec.mesh.localToWorld(new THREE.Vector3(rec.w / 2, rec.h / 2, rec.len / 2));
      var pl = play3dProject(fl.x, fl.y, fl.z), pr = play3dProject(fr.x, fr.y, fr.z);
      var el = rec.el;
      return {
        note: rec.note, side: rec.side,
        wFront: pl && pr ? Math.abs(pr.x - pl.x) : rec.w,
        hidden: el ? el.getAttribute("aria-hidden") : "true",
        pointerEvents: "none"
      };
    });
    return out;
  }


  function buildPlayKeyboard(kb, opts) {
    var whites = opts.whites, N = opts.whiteCount, prop = opts.prop, face = opts.face, pad = opts.pad;
    var keyH = opts.keyH, tiltDeg = opts.tiltDeg, tiltK = opts.tiltK, fit = opts.fit, availW = opts.availW;
    var blackRatio = prop.blackWidthRatio, blackLen = PLAY_BLACK_LEN;
    var yBack = 0, yFront = keyH, yBottom = keyH + face, yBlack = keyH * blackLen;
    var wFront = availW, wBottom = availW;
    var wBack = wFront / tiltK;
    var viewW = wFront;
    var geo = {
      yBack: yBack, yFront: yFront, yBottom: yBottom, yBlack: yBlack,
      wBack: wBack, wFront: wFront, wBottom: wBottom, viewW: viewW,
      whiteCount: N, whites: whites.slice(), blackRatio: blackRatio, blackLen: blackLen,
      face: face, bface: faceBlack(face, keyH), tilt: tiltDeg, tiltK: tiltK, ratio: fit.ratio,
      pad: pad, keyH: keyH
    };
    playGeo = geo;
    pressAnim = {};
    kb.classList.add("kb-geo");
    kb.classList.toggle("kb-tilt", tiltDeg > 0);
    kb.style.width = viewW.toFixed(1) + "px";
    kb.style.height = Math.round(keyH) + "px";
    kb.style.margin = "0 auto";
    kb.style.transform = "";
    kb.style.transformOrigin = "";
    kb.style.marginBottom = "";
    kb.style.position = "relative";
    els.kbScroll.style.paddingBottom = pad + "px";

    var svg = svgEl("svg", {
      viewBox: "0 0 " + viewW.toFixed(2) + " " + yBottom.toFixed(2),
      width: String(viewW),
      height: String(yBottom),
      "aria-hidden": "false"
    });
    var defs = svgEl("defs", {});
    defs.appendChild(svgGrad("pf-wt", 0.35, 1, [["0%", "#e4d9c8"], ["35%", "#faf7f1"], ["100%", "#f3ece0"]]));
    defs.appendChild(svgGrad("pf-wth", 0.35, 1, [["0%", "#d4c9b8"], ["35%", "#efe6d8"], ["100%", "#e6ddcf"]]));
    defs.appendChild(svgGrad("pf-wtn", 0.35, 1, [["0%", "#f3e6cc"], ["40%", "#f6e3b8"], ["100%", "#efd19a"]]));
    defs.appendChild(svgGrad("pf-wts", 0.35, 1, [["0%", "#e6d3b4"], ["100%", "#e8d5b0"]]));
    defs.appendChild(svgGrad("pf-wf", 0, 1, [["0%", "#c4b598"], ["90%", "#b8a888"], ["100%", "#8a7a62"]]));
    defs.appendChild(svgGrad("pf-bt", 0.35, 1, [["0%", "#4d453c"], ["50%", "#362f29"], ["100%", "#221d19"]]));
    defs.appendChild(svgGrad("pf-bth", 0.35, 1, [["0%", "#3f3932"], ["50%", "#2c2621"], ["100%", "#1a1613"]]));
    defs.appendChild(svgGrad("pf-btn", 0.35, 1, [["0%", "#5a4630"], ["100%", "#3a2c1c"]]));
    defs.appendChild(svgGrad("pf-bf", 0, 1, [["0%", "#15110e"], ["100%", "#000000"]]));
    svg.appendChild(defs);

    function makeKey(cls, note, polys, boundary) {
      var g = svgEl("g", {
        "class": cls,
        "data-note": String(note),
        role: "button",
        tabindex: "0",
        "aria-label": noteName(note)
      });
      if (boundary != null) g.setAttribute("data-boundary", String(boundary));
      var dark = cls.indexOf("black") >= 0 || cls.indexOf("silhouette") >= 0;
      var top = svgEl("polygon", { "class": "key-top", points: polys.top, fill: "url(#" + (dark ? "pf-bt" : "pf-wt") + ")" });
      var face = svgEl("polygon", { "class": "key-face", points: polys.face, fill: "url(#" + (dark ? "pf-bf" : "pf-wf") + ")" });
      var edge = svgEl("polyline", { "class": "key-edge", points: polys.edge });
      g.appendChild(top);
      g.appendChild(face);
      g.appendChild(edge);
      if (cls.indexOf("white") >= 0 && note % 12 === 0) {
        var lab = svgEl("text", { "class": "oct", "text-anchor": "middle", x: polys.cxTop.toFixed(2), y: (polys.yFront - 8).toFixed(2) });
        lab.textContent = noteName(note);
        g.appendChild(lab);
      }
      if (cls.indexOf("silhouette") < 0) bindKey(g, note);
      else {
        g.removeAttribute("role");
        g.removeAttribute("tabindex");
        g.setAttribute("aria-hidden", "true");
        g.removeAttribute("aria-label");
      }
      return g;
    }

    var i, n, polys, g, divs = svgEl("g", { "class": "key-divs", "aria-hidden": "true" });
    for (i = 0; i < whites.length; i++) {
      n = whites[i];
      polys = playWhitePolys(geo, i, playKeyDrop(n, false));
      pressNow[n] = playKeyDrop(n, false);
      svg.appendChild(makeKey("key white", n, polys, null));
      if (i > 0) {
        var yb = geo.yBack, ye = geo.yBottom, x0 = playWhiteX(geo, i, yb), x1 = playWhiteX(geo, i, geo.yFront), x2 = playWhiteX(geo, i, ye);
        divs.appendChild(svgEl("polyline", { "class": "key-div", points: playPts([x0, yb, x1, geo.yFront, x2, ye]) }));
      }
    }
    svg.appendChild(divs);

    var whiteIndex = 0, range = displayedRange();
    for (n = range.low; n <= range.high; n++) {
      if (!isBlack(n)) { whiteIndex++; continue; }
      polys = playBlackPolys(geo, whiteIndex, playKeyDrop(n, true), null);
      pressNow[n] = playKeyDrop(n, true);
      svg.appendChild(makeKey("key black", n, polys, whiteIndex));
    }
    var keysM = playKeysMode();
    if (playKeyEdges(keysM)) {
      [[range.low - 1, 0, "left"], [range.high + 1, N, "right"]].forEach(function (e) {
        if (e[0] < 0 || e[0] > 127 || !isBlack(e[0])) return;
        polys = playBlackPolys(geo, e[1], 0, e[2]);
        g = makeKey("key-silhouette " + e[2], e[0], polys, e[1]);
        g.setAttribute("fill", "url(#pf-bt)");
        svg.appendChild(g);
      });
    }
    kb.appendChild(svg);
    kb.classList.remove("kb-3d");
    if (play3dSupported()) {
      try {
        play3dBuild(kb, geo, opts);
        kb.classList.add("kb-3d");
      } catch (err) {
        if (play3d) play3d.failed = true;
        try { play3dDispose(); } catch (e2) {}
        kb.classList.remove("kb-3d");
      }
    } else {
      play3dDispose();
    }
  }

  function buildKeyboard() {
    var kb = els.keyboard;
    var whites = whiteNotesInRange();
    var whiteCount = whites.length || 1;

    kb.innerHTML = "";
    var whitesEl = document.createElement("div");
    whitesEl.className = "whites";
    var blacksEl = document.createElement("div");
    blacksEl.className = "blacks";

    // Proportions come from data/key-proportions.json: mini before a keyboard
    // is connected, then the matched model's measurements or its key-type default.
    var prop = keyProportions(activeKeyboard());
    var KEY_RATIO = prop.whiteAspect;
    var minWhite = 16;
    var scrollW = els.kbScroll.clientWidth || 360;
    var inset = 4;
    var landscape = window.matchMedia("(orientation: landscape) and (max-height: 540px)").matches;
    var playMode = document.body.classList.contains("mode-play");
    var blackLen = prop.blackLengthRatio;
    var maxH;
    if (playMode) {
      // Shared 2D piano at the bottom: fill the width, use the White Key Length
      // slider (a share of the viewport), and cap so the menu keeps most of the screen.
      var viewH = window.innerHeight;
      maxH = (landscape ? PLAY_KEY_CAP_LAND : PLAY_KEY_CAP_PORT) * viewH;
      playKeyH = { now: 0, min: PLAY_KEY_MIN_PX, max: maxH, view: viewH, land: landscape, pad: 7 };
      blackLen = play3dBlackLenRatio();
    } else if (landscape) {
      maxH = Math.max(90, els.kbScroll.clientHeight || 140);
    } else {
      maxH = Math.max(110, Math.round(window.innerHeight * 0.45));
    }
    var tiltDeg = 0;
    playTiltDeg = tiltDeg;
    var tilt = false;
    var tiltK = 1;
    var whiteW = Math.max(minWhite, (scrollW - inset * 2) / whiteCount);
    var height = whiteW * KEY_RATIO;
    if (playMode) {
      height = clampWhiteH(playWhiteHShare(), landscape, viewH) * viewH;
      height = Math.max(PLAY_KEY_MIN_PX, Math.min(maxH, height));
    } else if (height > maxH) height = maxH;
    var width = whiteW * whiteCount;
    if (playMode) playKeyH.now = height;
    playGeo = null;
    if (typeof play3dDispose === "function") play3dDispose();
    kb.classList.remove("kb-geo");
    kb.classList.remove("kb-3d");
    play3dDispose();
    kb.style.width = width + "px";
    kb.style.height = Math.round(height) + "px";
    kb.style.margin = "0 auto";
    kb.classList.toggle("kb-tilt", tilt);
    kb.style.transformOrigin = tilt ? "50% 0" : "";
    kb.style.transform = tilt ? "perspective(" + Math.round(height * 4) + "px) rotateX(" + tiltDeg + "deg)" : "";
    // A transform does not change layout, so give back the height the tilt hides.
    var hidden = tilt ? Math.round(height) * (1 - Math.cos(tiltDeg * Math.PI / 180) * tiltK) : 0;
    kb.style.marginBottom = hidden > 0 ? -hidden.toFixed(1) + "px" : "";
    kb.style.setProperty("--black-len", (blackLen * 100).toFixed(2) + "%");
    // Corner rounding scales with key width (a real key is only slightly rounded).
    kb.style.setProperty("--wr", Math.min(4, Math.max(1, whiteW * 0.08)).toFixed(1) + "px");
    kb.style.setProperty("--br", Math.min(2.5, Math.max(0.8, whiteW * 0.05)).toFixed(1) + "px");
    els.kbScroll.style.paddingBottom = "";

    for (var i = 0; i < whites.length; i++) {
      var n = whites[i];
      var b = document.createElement("button");
      b.type = "button";
      b.className = "key white";
      b.dataset.note = String(n);
      b.setAttribute("aria-label", noteName(n));
      if (n % 12 === 0) {
        var oct = document.createElement("span");
        oct.className = "oct";
        oct.textContent = noteName(n);
        b.appendChild(oct);
      }
      bindKey(b, n);
      whitesEl.appendChild(b);
    }

    var blackW = Math.max(8, whiteW * prop.blackWidthRatio);
    blacksEl.style.width = width + "px";
    var whiteIndex = 0;
    var range = displayedRange();
    for (var n = range.low; n <= range.high; n++) {
      if (!isBlack(n)) {
        whiteIndex++;
        continue;
      }
      var b = document.createElement("button");
      b.type = "button";
      b.className = "key black";
      b.dataset.note = String(n);
      b.setAttribute("aria-label", noteName(n));
      // Center on the boundary after the preceding white key.
      var left = whiteIndex * whiteW - blackW / 2;
      b.style.width = blackW + "px";
      b.style.left = left + "px";
      bindKey(b, n);
      blacksEl.appendChild(b);
    }
    // Play, Octave, Tight and Plus one: a black key just outside either end shows as a half silhouette (not a key).
    var keysM = playMode ? playKeysMode() : "";
    if (playKeyEdges(keysM)) {
      [[range.low - 1, 0, "left"], [range.high + 1, width - blackW / 2, "right"]].forEach(function (e) {
        if (e[0] < 0 || e[0] > 127 || !isBlack(e[0])) return;
        var sil = document.createElement("div");
        sil.className = "key-silhouette " + e[2];
        sil.setAttribute("aria-hidden", "true");
        sil.dataset.note = String(e[0]);
        sil.style.width = blackW / 2 + "px";
        sil.style.left = e[1] + "px";
        blacksEl.appendChild(sil);
      });
    }

    kb.appendChild(whitesEl);
    kb.appendChild(blacksEl);
    updateRangeLabel();
    refreshKeyLights();
    // Re-apply Wait-mode lights and falling-note columns after any rebuild.
    if (play) {
      play.lit = "";
      if (document.body.classList.contains("mode-play")) drawHighway();
    }
  }

  function bindKey(el, note) {
    el.addEventListener("pointerdown", function (e) { keyPointerDown(e, el, note); });
    el.addEventListener("pointermove", keyPointerMove);
    el.addEventListener("pointerup", keyPointerUp);
    el.addEventListener("pointercancel", keyPointerUp);
    if (el.tagName === "BUTTON") return;
    el.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      if (e.repeat) return;
      noteOn(note, 80, 1, "touch");
      logMessage([0x90, note, 80], performance.now(), "touch");
    });
    el.addEventListener("keyup", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      noteOff(note, 0, 1, "touch");
      logMessage([0x80, note, 0], performance.now(), "touch");
    });
  }

  function keyEl(note) {
    return els.keyboard.querySelector('[data-note="' + note + '"]');
  }

  // Press depth: velocity 1-127 drops the front edge by that share of the key's front face.
  function keyPressDepth(vel) {
    vel = +vel;
    if (!(vel > 0)) return 0;
    return Math.min(127, vel) / 127;
  }
  function keyPressDrop(vel, face) {
    return keyPressDepth(vel) * Math.max(0, +face || 0);
  }
  function keyFacePx(el) {
    if (el.classList.contains("black")) return document.body.classList.contains("mode-play") ? playFaceH.black : 4;
    return document.body.classList.contains("mode-play") ? playFaceH.white : 3;
  }
  function setPlayKeyFill(el) {
    if (!el || !playGeo) return;
    var black = el.classList.contains("black") || el.classList.contains("key-silhouette");
    var held = el.classList.contains("held");
    var next = el.classList.contains("next") && !held;
    var sus = el.classList.contains("sustained") && !held;
    var top = el.querySelector(".key-top"), face = el.querySelector(".key-face");
    if (!top) return;
    if (black) {
      top.setAttribute("fill", next ? "url(#pf-btn)" : (held ? "url(#pf-bth)" : "url(#pf-bt)"));
      if (face) face.setAttribute("fill", "url(#pf-bf)");
    } else {
      top.setAttribute("fill", next ? "url(#pf-wtn)" : (held ? "url(#pf-wth)" : (sus ? "url(#pf-wts)" : "url(#pf-wt)")));
      if (face) face.setAttribute("fill", "url(#pf-wf)");
    }
    play3dApplyFill(+el.dataset.note);
    play3dRequestRender();
  }
  function setKeyVisual(note) {
    var el = keyEl(note);
    if (!el) return;
    var h = state.held[note];
    var sus = !!state.sustained[note];
    var target;
    if (h) {
      el.classList.add("held");
      el.classList.toggle("sustained", sus);
      target = keyPressDrop(h.vel, keyFacePx(el));
    } else {
      el.classList.remove("held");
      el.classList.toggle("sustained", sus);
      target = 0;
    }
    if (playGeo && el.closest && el.closest(".kb-geo")) {
      setPlayKeyFill(el);
      if (startPressAnim(note, target)) {
        if (!pressRaf) pressRaf = requestAnimationFrame(tickPress);
      } else {
        var black = el.classList.contains("black");
        var i, polys;
        pressNow[note] = target;
        if (black) polys = playBlackPolys(playGeo, +el.getAttribute("data-boundary"), target, null);
        else {
          i = playGeo.whites.indexOf(note);
          if (i < 0) return;
          polys = playWhitePolys(playGeo, i, target);
        }
        applyPlayKeyShape(el, polys);
        play3dApplyPress(note, target);
        play3dRequestRender();
      }
    } else {
      el.style.setProperty("--drop", target.toFixed(1) + "px");
    }
  }

  function refreshKeyLights() {
    var keys = els.keyboard.querySelectorAll(".key");
    for (var i = 0; i < keys.length; i++) {
      setKeyVisual(parseInt(keys[i].dataset.note, 10));
    }
    updateReadout();
  }

  function scrollNoteIntoView(note) {
    var el = keyEl(note);
    if (!el) return;
    var sc = els.kbScroll;
    var left = el.offsetLeft;
    var right = left + el.offsetWidth;
    if (el.classList.contains("black")) {
      left = parseFloat(el.style.left) || left;
      right = left + (parseFloat(el.style.width) || el.offsetWidth);
    }
    if (left < sc.scrollLeft + 8) {
      sc.scrollLeft = Math.max(0, left - 24);
    } else if (right > sc.scrollLeft + sc.clientWidth - 8) {
      sc.scrollLeft = right - sc.clientWidth + 24;
    }
  }

  /* ---------- notes / sustain ---------- */

  function noteOn(note, vel, ch, source) {
    if (note < 0 || note > 127) return;
    if (source === "midi" && state.rangeFixed && state.rangeDevice) {
      // Known keyboard size: a note outside the view means the octave buttons moved.
      shiftToInclude(note);
      learnNote(state.lastDeviceName || state.rangeDevice, note - 12 * state.octaveShift);
    } else {
      extendRangeTo(note);
      if (source === "midi") learnNote(state.lastDeviceName || state.rangeDevice, note);
    }
    var entry = state.held[note] || { vel: vel, sources: {} };
    entry.vel = vel;
    entry.sources[source] = (source === "midi") ? ch : true;
    state.held[note] = entry;
    delete state.sustained[note];
    setKeyVisual(note);
    fountainNoteOn(note, vel); // sliding onto a key (glide) fountains like pressing it
    gameNoteOn(note);
    ntnNoteOn(note);
    simonNoteOn(note);
    soundNoteOn(note, vel, source);
    // Glide notes sound and light up, but they do not count as taps or MIDI:
    // no Wait-for-me advance, no session high/low or last-note stats.
    if (source !== "glide") {
      // On-screen taps count too, so the readout can be tried without a keyboard.
      state.last = { note: note, vel: vel, ch: ch, name: noteName(note) };
      if (state.seenLow == null || note < state.seenLow) state.seenLow = note;
      if (state.seenHigh == null || note > state.seenHigh) state.seenHigh = note;
      scrollNoteIntoView(note);
      playKey(note);
    }
    updateReadout();
  }

  function noteOff(note, vel, ch, source) {
    var entry = state.held[note];
    if (entry) {
      delete entry.sources[source];
      var still = false;
      for (var k in entry.sources) { if (entry.sources.hasOwnProperty(k)) still = true; }
      if (!still) {
        delete state.held[note];
        if (state.sustainOn && source === "midi") {
          state.sustained[note] = true;
        }
      }
    } else if (state.sustainOn && source === "midi") {
      state.sustained[note] = true;
    }
    setKeyVisual(note);
    updateReadout();
    if (!state.held[note] && !state.sustained[note]) fountainRelease(note); // pedal keeps it streaming, like the sound
    if (!state.held[note] && !state.sustained[note]) soundNoteOff(note);
  }

  function setSustain(on) {
    state.sustainOn = on;
    if (!on) {
      Object.keys(state.sustained).forEach(function (n) {
        if (!state.held[n]) { soundNoteOff(parseInt(n, 10)); fountainRelease(parseInt(n, 10)); }
      });
      state.sustained = {};
    }
    refreshKeyLights();
  }

  function countHeld() {
    var n = 0;
    for (var k in state.held) if (state.held.hasOwnProperty(k)) n++;
    return n;
  }

  function updateReadout() {
    if (state.last) {
      els.lastName.textContent = state.last.name;
      els.lastNum.textContent = String(state.last.note);
      els.lastVel.textContent = String(state.last.vel);
      els.lastCh.textContent = String(state.last.ch);
    }
    els.heldCount.textContent = String(countHeld());
    els.sustain.textContent = state.sustainOn ? "on" : "off";
    els.sustain.classList.toggle("on", state.sustainOn);
    els.seenLow.textContent = state.seenLow == null ? "—" : (noteName(state.seenLow) + "  (" + state.seenLow + ")");
    els.seenHigh.textContent = state.seenHigh == null ? "—" : (noteName(state.seenHigh) + "  (" + state.seenHigh + ")");
    renderLatency();
  }

  /* ---------- latency ---------- */

  function recordLatency(eventStamp) {
    var stamp = eventStamp;
    // Double rAF waits until after the update has been painted. A single rAF
    // can fire with the current frame's timestamp, which is earlier than the
    // MIDI event and would look like a negative delay.
    requestAnimationFrame(function () {
      requestAnimationFrame(function (frameTime) {
        var end = frameTime;
        if (!(end >= stamp)) end = performance.now();
        var delay = end - stamp;
        if (!isFinite(delay) || delay < 0 || delay > 2000) return;
        state.latency.push(delay);
        if (state.latency.length > LATENCY_SAMPLES) state.latency.shift();
        renderLatency();
      });
    });
  }

  function renderLatency() {
    var arr = state.latency;
    if (!arr.length) {
      els.latency.innerHTML = "On-screen delay: — <em>(estimate of visual lag, not audio)</em>";
      return;
    }
    var sum = 0, min = arr[0], max = arr[0];
    for (var i = 0; i < arr.length; i++) {
      sum += arr[i];
      if (arr[i] < min) min = arr[i];
      if (arr[i] > max) max = arr[i];
    }
    var avg = sum / arr.length;
    var mean = avg;
    var vsum = 0;
    for (var j = 0; j < arr.length; j++) {
      var d = arr[j] - mean;
      vsum += d * d;
    }
    var jitter = Math.sqrt(vsum / arr.length);
    els.latency.innerHTML =
      "On-screen delay: <b>" + avg.toFixed(1) + " ms</b> avg" +
      " (" + min.toFixed(1) + "–" + max.toFixed(1) + ", jitter " + jitter.toFixed(1) + " ms)" +
      " <em>— estimate of visual lag, not audio</em>";
  }

  /* ---------- log ---------- */

  // Column form for the log: [event, note or controller, value, channel].
  function decodeParts(bytes) {
    if (!bytes || !bytes.length) return ["(empty)", "", "", ""];
    var st = bytes[0];
    if (st >= 0xF0) {
      var sys = decodeMessage(bytes);
      if (st === 0xF0) return ["SysEx", "", bytes.length + " B", ""];
      if (st === 0xF2 && bytes.length > 2) return ["Song pos", "", String((bytes[2] << 7) | bytes[1]), ""];
      return [sys, "", "", ""];
    }
    var type = st & 0xF0, ch = String((st & 0x0F) + 1);
    var d1 = bytes.length > 1 ? bytes[1] : 0;
    var d2 = bytes.length > 2 ? bytes[2] : 0;
    var note = noteName(d1) + " (" + d1 + ")";
    if (type === 0x90) return d2 === 0 ? ["Note off", note, "0", ch] : ["Note on", note, String(d2), ch];
    if (type === 0x80) return ["Note off", note, String(d2), ch];
    if (type === 0xA0) return ["Poly AT", note, String(d2), ch];
    if (type === 0xB0) {
      // Pedals (sustain, sostenuto, soft): 64 and up is down, below is up.
      // The controller's name goes in Event. Pedals (64 and up is down) say down or up;
      // the portamento switch says on or off.
      var ev = CC_NAMES[d1] || "Control";
      if (d1 === 64 || d1 === 66 || d1 === 67) ev += d2 >= 64 ? " down" : " up";
      else if (d1 === 65) ev += d2 >= 64 ? " on" : " off";
      return [ev, "Ctrl (" + d1 + ")", String(d2), ch];
    }
    if (type === 0xC0) return ["Program", String(d1), "", ch];
    if (type === 0xD0) return ["Aftertouch", "", String(d1), ch];
    if (type === 0xE0) return ["Pitch bend", "", String(((d2 << 7) | d1) - 8192), ch];
    return ["0x" + st.toString(16).toUpperCase(), "", "", ""];
  }

  function decodeMessage(bytes) {
    if (!bytes || !bytes.length) return "(empty)";
    var st = bytes[0];
    if (st === 0xF8) return "Clock";
    if (st === 0xFA) return "Start";
    if (st === 0xFB) return "Continue";
    if (st === 0xFC) return "Stop";
    if (st === 0xFE) return "Active sensing";
    if (st === 0xFF) return "System reset";
    if (st === 0xF0) return "SysEx (" + bytes.length + " bytes)";
    if (st === 0xF1) return "MTC quarter frame";
    if (st === 0xF2) return "Song position";
    if (st === 0xF3) return "Song select";
    if (st === 0xF6) return "Tune request";
    var type = st & 0xF0;
    var ch = (st & 0x0F) + 1;
    var d1 = bytes.length > 1 ? bytes[1] : 0;
    var d2 = bytes.length > 2 ? bytes[2] : 0;
    if (type === 0x90) {
      // A note on at velocity 0 works as a note off but is a different message.
      if (d2 === 0) return "Note on " + noteName(d1) + " (" + d1 + ") vel 0 (off) ch " + ch;
      return "Note on " + noteName(d1) + " (" + d1 + ") vel " + d2 + " ch " + ch;
    }
    if (type === 0x80) return "Note off " + noteName(d1) + " (" + d1 + ") vel " + d2 + " ch " + ch;
    if (type === 0xA0) return "Poly aftertouch " + noteName(d1) + " (" + d1 + ") " + d2 + " ch " + ch;
    if (type === 0xB0) {
      var ccName = CC_NAMES[d1] ? " " + CC_NAMES[d1] : "";
      return "CC " + d1 + ccName + " " + d2 + " ch " + ch;
    }
    if (type === 0xC0) return "Program change " + d1 + " ch " + ch;
    if (type === 0xD0) return "Channel aftertouch " + d1 + " ch " + ch;
    if (type === 0xE0) {
      var bend = (d2 << 7) | d1;
      return "Pitch bend " + bend + " ch " + ch;
    }
    return "Status 0x" + st.toString(16).toUpperCase();
  }

  // Standard controller names (MIDI 1.0 spec), shown after the CC number.
  var CC_NAMES = {
    0: "Bank select", 1: "Mod wheel", 2: "Breath", 4: "Foot pedal",
    5: "Porta time", 7: "Volume", 8: "Balance", 10: "Pan", 11: "Expression",
    32: "Bank sel LSB", 64: "Sustain", 65: "Portamento", 66: "Sostenuto",
    67: "Soft pedal", 68: "Legato", 120: "All sound off", 121: "Reset ctrls",
    122: "Local control", 123: "All notes off"
  };

  // Gap since the previous log line, the way MIDI monitors show timing.
  function pushLog(row) {
    var prev = state.log.length ? state.log[state.log.length - 1].t : null;
    row.gap = prev === null ? null : Math.max(0, row.t - prev);
    state.log.push(row);
    if (state.log.length > MAX_LOG) state.log.shift();
    renderLog();
  }

  function fmtGap(g) {
    // Number and unit in separate spans so numbers right-align and units line up.
    var num, unit;
    if (g === null || g === undefined) return '<span class="gn gs">start</span>';
    // ms, then s, m, h, d; one decimal below 10, whole numbers above, so it stays 3 digits.
    if (g < 999.5) { num = String(Math.round(g)); unit = "ms"; }
    else {
      var steps = [[1000, "s", 60], [60000, "m", 60], [3600000, "h", 24], [86400000, "d", Infinity]];
      for (var i = 0; i < steps.length; i++) {
        var v = g / steps[i][0];
        var txt = v < 9.95 ? v.toFixed(1) : String(Math.round(v));
        if (Number(txt) < steps[i][2] || i === steps.length - 1) { num = txt; unit = steps[i][1]; break; }
      }
    }
    return '<span class="gn">' + num + '</span><span class="gu">' + unit + "</span>";
  }

  function isRealtimeFiltered(bytes) {
    if (!bytes.length) return false;
    var st = bytes[0];
    return st === 0xFE || st === 0xF8;
  }

  function logMessage(bytes, stamp, source) {
    if (state.filterRealtime && isRealtimeFiltered(bytes)) return;
    var row = {
      t: stamp,
      hex: hexBytes(bytes),
      decoded: decodeMessage(bytes),
      parts: decodeParts(bytes),
      source: source || "midi"
    };
    pushLog(row);
  }

  // Device connects and disconnects, shown in the log alongside messages.
  function logEvent(text) {
    pushLog({ t: performance.now(), event: text });
  }

  // Log an input only when its connected/disconnected state actually changes.
  function notePortState(port) {
    if (!port || port.type !== "input") return;
    state.portStates = state.portStates || {};
    var key = port.id || port.name;
    if (state.portStates[key] === port.state) return;
    state.portStates[key] = port.state;
    var name = port.name || port.id || "MIDI keyboard";
    logEvent((port.state === "connected" ? "Connected: " : "Disconnected: ") + name);
  }

  function cell(cls, text) {
    return '<span class="' + cls + '">' + escapeHtml(text) + "</span>";
  }

  // Note / CC # cell: name and "/ number" in separate slots so the slashes line up with the header.
  function dSplit(name, num) {
    return '<span class="d split"><span class="dn">' + name + '</span><span class="dc">/ ' + num + "</span></span>";
  }
  function dCell(text) {
    var m = /^(.*) \((\d+)\)$/.exec(text || "");
    if (!m) return cell("d", text);
    return dSplit(escapeHtml(m[1]), m[2]);
  }

  function renderLog() {
    if (!state.log.length) {
      els.log.innerHTML = '<div class="empty">No messages yet.</div>';
      return;
    }
    // Header, then newest first (easier on a phone).
    var html = '<div class="row head">' + cell("t", "Delta") + dSplit("Note", "#") +
      cell("ev", "Event") + cell("val", "Value") + cell("c", "Ch") + cell("hex", "Bytes") + "</div>";
    for (var i = state.log.length - 1; i >= 0; i--) {
      var r = state.log[i];
      if (r.event) {
        html += '<div class="row event' + (/blocked|not allowed$/.test(r.event) ? " err" : (/^Disconnected|not set$/.test(r.event) ? " off" : "")) + '">' +
          '<span class="t">' + fmtGap(r.gap) + '</span><span class="msg">' + escapeHtml(r.event) + "</span></div>";
        continue;
      }
      var p = r.parts || [r.decoded, "", "", ""];
      html += '<div class="row' + (r.source === "touch" || r.source === "glide" ? " touch" : "") + '">' +
        '<span class="t">' + fmtGap(r.gap) + "</span>" +
        dCell(p[1]) + cell("ev", p[0]) + cell("val", p[2]) + cell("c", p[3]) +
        // On-screen taps send no MIDI bytes, so say so instead.
        (r.source === "touch" ? cell("hex", "tap") : r.source === "glide" ? cell("hex", "slide") : '<span class="hex">' + r.hex + "</span>") +
        "</div>";
    }
    els.log.innerHTML = html;
  }

  /* ---------- incoming MIDI ---------- */

  function handleBytes(bytes, stamp, source) {
    source = source || "midi";
    if (!bytes || !bytes.length) return;
    if (source === "midi") noteDebugMidi(bytes);
    logMessage(bytes, stamp, source);
    if (source === "midi" && !isRealtimeFiltered(bytes)) {
      recordLatency(stamp);
    }

    var st = bytes[0];
    // Real-time single-byte messages: ignore for note state.
    if (st >= 0xF8) return;

    var type, ch, data, di;
    if (st < 0x80) {
      // Running status
      if (!state.runningStatus) return;
      type = state.runningStatus & 0xF0;
      ch = (state.runningStatus & 0x0F) + 1;
      data = bytes;
      di = 0;
    } else if (st < 0xF0) {
      state.runningStatus = st;
      type = st & 0xF0;
      ch = (st & 0x0F) + 1;
      data = bytes;
      di = 1;
    } else {
      state.runningStatus = 0;
      return;
    }

    var d1 = data.length > di ? data[di] : 0;
    var d2 = data.length > di + 1 ? data[di + 1] : 0;

    if (type === 0x90) {
      if (d2 === 0) noteOff(d1, d2, ch, "midi");
      else noteOn(d1, d2, ch, "midi");
    } else if (type === 0x80) {
      noteOff(d1, d2, ch, "midi");
    } else if (type === 0xB0 && d1 === 64) {
      setSustain(d2 >= 64);
    }
  }

  function onMIDIMessage(event) {
    var arr = [];
    var d = event.data;
    for (var i = 0; i < d.length; i++) arr.push(d[i]);
    var stamp = (typeof event.timeStamp === "number") ? event.timeStamp : performance.now();
    var t = event.target || event.currentTarget;
    state.lastDeviceName = (t && t.name) || state.rangeDevice;
    handleBytes(arr, stamp, "midi");
  }

  /* ---------- MIDI access / devices ---------- */

  function listInputNames(access) {
    var names = [];
    if (!access) return names;
    access.inputs.forEach(function (input) {
      if (input.state === "connected") {
        names.push(input.name || input.id || "Unnamed device");
      }
    });
    return names;
  }

  function logNote(text) {
    try { setStatus("err", escapeHtml(text)); } catch (e) {}
  }

  var STATUS_DOTS = "<span class=\"dots\"><span>.</span><span>.</span><span>.</span></span>";
  var NO_KEYBOARD_HTML = "Connect a MIDI keyboard";
  var STATE_CHANGE_DEBOUNCE = 200;
  var SCAN_MIN_MS = 400;
  var AUTO_ENUMERATE_MS = 2000;
  var AUTO_REFRESH_EVERY = 3;
  var HIDDEN_RECONNECT_MIN_MS = 1000;
  var attachedInputs = [];
  var stateChangeTimer = null;
  var pendingStatePorts = [];
  var stateChangeHandler = null;
  var hookedAccess = null;
  var scanInFlight = false;
  var autoDetectEnabled = true;
  var autoDetectTimer = null;
  var autoDetectWakeTimer = null;
  var autoDetectCycles = 0;
  var lastAccessAt = 0;
  var hiddenAt = 0;
  var pendingReconnect = false;

  function inputKey(input) {
    return (input && (input.id || input.name)) || input;
  }

  // Bind live inputs, open ports that are connected but not yet open, and
  // drop handlers on ports that have gone. Assigning onmidimessage (instead
  // of addEventListener) so a replug cannot stack handlers.
  function syncInputs(access) {
    var seen = {};
    if (access && access.inputs) {
      access.inputs.forEach(function (input) {
        seen[inputKey(input)] = true;
        notePortState(input);
        if (input.state === "disconnected") {
          if (input.onmidimessage) input.onmidimessage = null;
          return;
        }
        if (input.onmidimessage !== onMIDIMessage) {
          input.onmidimessage = onMIDIMessage;
        }
        // Some Android browsers leave a connected port in "closed" or "pending"
        // until open() is called.
        if (input.open && input.connection !== "open") {
          input.open().then(function () {
            updateConnectionStatus();
          }).catch(function (e) {
            logEvent("Could not open " + (input.name || "input") + ": " + (e && e.message || e));
          });
        }
      });
    }
    attachedInputs.forEach(function (input) {
      if (!seen[inputKey(input)] && input.onmidimessage) {
        input.onmidimessage = null;
      }
    });
    attachedInputs = [];
    if (access && access.inputs) {
      access.inputs.forEach(function (input) {
        if (input.onmidimessage === onMIDIMessage) attachedInputs.push(input);
      });
    }
  }

  function updateConnectionStatus() {
    var access = state.access;
    if (!access) return;
    // Keep the brief Scanning… state visible for its minimum time.
    if (scanInFlight) return;
    var names = listInputNames(access);
    applyDeviceRange(names);
    if (names.length) {
      var list = names.map(function (n) { return "<strong>" + escapeHtml(n) + "</strong>"; }).join(", ");
      setStatus("ok", "Connected: " + list);
      document.body.classList.add("is-connected");
      requestWakeLock();
      autoDetectCycles = 0;
      stopAutoDetect();
    } else {
      if (usbPending) showConnect(); else setStatus("warn", NO_KEYBOARD_HTML);
      document.body.classList.remove("is-connected");
      releaseWakeLock();
      scheduleAutoDetect();
    }
    if (debugState.open) renderDebug();
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }

  function unhookStateChange(access) {
    if (stateChangeTimer) {
      clearTimeout(stateChangeTimer);
      stateChangeTimer = null;
    }
    pendingStatePorts = [];
    if (!access && hookedAccess) access = hookedAccess;
    if (!access) return;
    if (access.removeEventListener && stateChangeHandler) {
      try { access.removeEventListener("statechange", stateChangeHandler); } catch (e) {}
    }
    if (access.onstatechange === stateChangeHandler) access.onstatechange = null;
    if (hookedAccess === access) hookedAccess = null;
    stateChangeHandler = null;
  }

  function hookStateChange(access) {
    if (!access) return;
    if (hookedAccess === access && stateChangeHandler) return;
    if (hookedAccess) unhookStateChange(hookedAccess);
    stateChangeHandler = function (e) {
      if (e && e.port) pendingStatePorts.push(e.port);
      if (stateChangeTimer) clearTimeout(stateChangeTimer);
      // Android often fires a burst of statechange events for one plug.
      stateChangeTimer = setTimeout(function () {
        stateChangeTimer = null;
        var ports = pendingStatePorts;
        pendingStatePorts = [];
        ports.forEach(function (port) {
          notePortState(port);
          noteDebugStateChange(port);
        });
        syncInputs(access);
        updateConnectionStatus();
        var lostLast = ports.some(function (p) {
          return p && p.type === "input" && p.state === "disconnected";
        }) && listInputNames(access).length === 0;
        if (lostLast) {
          Object.keys(state.held).forEach(function (n) { noteOff(parseInt(n, 10), 0, 1, "midi"); });
        }
      }, STATE_CHANGE_DEBOUNCE);
    };
    hookedAccess = access;
    // Prefer addEventListener when the access is an EventTarget; otherwise
    // the onstatechange property. Do not hook both, or one event would run twice
    // (the debounce would still fire once, but notePortState would see duplicates).
    if (typeof access.addEventListener === "function") {
      access.addEventListener("statechange", stateChangeHandler);
    } else {
      access.onstatechange = stateChangeHandler;
    }
  }

  // Let go of an old MIDIAccess: unhook statechange, drop midimessage
  // handlers, and close ports that are not the same object on `incoming`.
  // When incoming is null (dropAccess), every port is closed.
  function detachAccess(old, incoming) {
    if (!old) return;
    unhookStateChange(old);
    var keep = {};
    if (incoming && incoming.inputs) {
      incoming.inputs.forEach(function (input) { keep[inputKey(input)] = input; });
    }
    if (old.inputs) {
      old.inputs.forEach(function (input) {
        var same = !!(incoming && keep[inputKey(input)] === input);
        if (!same) {
          if (input.onmidimessage) input.onmidimessage = null;
          if (input.close) { try { input.close(); } catch (e) {} }
        }
      });
    }
    if (incoming !== old) {
      attachedInputs = attachedInputs.filter(function (input) {
        return !!(incoming && keep[inputKey(input)] === input);
      });
    }
  }

  // Clear on-screen held / sustained keys without logging. Notes released
  // while the tab is frozen would otherwise stay lit.
  function clearHeldVisuals() {
    var notes = {};
    Object.keys(state.held).forEach(function (n) { notes[n] = true; });
    Object.keys(state.sustained).forEach(function (n) { notes[n] = true; });
    state.held = {};
    state.sustained = {};
    state.sustainOn = false;
    fountainStopHeld();
    Object.keys(notes).forEach(function (n) { setKeyVisual(parseInt(n, 10)); });
    if (Object.keys(notes).length) updateReadout();
    silenceAll(true);
  }

  function onPageHidden() {
    if (!hiddenAt) hiddenAt = performance.now();
    stopAutoDetect();
    clearHeldVisuals();
    debugEvent("Page hidden.");
  }

  // Linux without ALSA sequencer (e.g. the Jetson Nano's stock kernel): Web MIDI
  // fails with InvalidStateError, so read the keyboard through the local bridge
  // (tools/midi-bridge.py on ws://127.0.0.1:8788) instead. Same minimal
  // MIDIAccess shape as window.AplusNative above.
  var bridge = null; // { ws, access } while connected to the local bridge

  function connectBridge() {
    if (bridge) return Promise.resolve(bridge.access);
    if (typeof WebSocket !== "function") return Promise.reject(new Error("no WebSocket"));
    return new Promise(function (resolve, reject) {
      var ws, settled = false;
      try { ws = new WebSocket("ws://127.0.0.1:8788"); } catch (e) { reject(e); return; }
      var access = { inputs: new Map(), onstatechange: null };
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch (e) {}
        reject(new Error("bridge timeout"));
      }, 1000);
      ws.onopen = function () {
        if (settled) { try { ws.close(); } catch (e) {} return; }
        settled = true;
        clearTimeout(timer);
        bridge = { ws: ws, access: access };
        resolve(access);
      };
      ws.onerror = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error("bridge unavailable"));
      };
      ws.onmessage = function (e) {
        var msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        if (!msg || bridge === null || bridge.ws !== ws) return;
        if (msg.type === "devices") {
          var ids = (msg.devices || []).map(function (d) { return String(d.id); });
          var changed = [];
          access.inputs.forEach(function (port, id) {
            if (ids.indexOf(id) < 0) {
              port.state = "disconnected";
              access.inputs.delete(id);
              changed.push(port);
            }
          });
          (msg.devices || []).forEach(function (d) {
            var id = String(d.id);
            if (access.inputs.has(id)) return;
            var port = { id: id, name: d.name, type: "input", state: "connected", connection: "open", onmidimessage: null };
            access.inputs.set(id, port);
            changed.push(port);
          });
          changed.forEach(function (port) {
            if (access.onstatechange) access.onstatechange({ port: port });
          });
        } else if (msg.type === "midi") {
          var port = access.inputs.get(String(msg.id));
          if (port && port.onmidimessage) port.onmidimessage({ data: new Uint8Array(msg.data), target: port, timeStamp: performance.now() });
        }
      };
      ws.onclose = function () {
        if (!bridge || bridge.ws !== ws) return;
        bridge = null;
        var gone = [];
        access.inputs.forEach(function (port) { port.state = "disconnected"; gone.push(port); });
        access.inputs.clear();
        gone.forEach(function (port) {
          if (access.onstatechange) access.onstatechange({ port: port });
        });
        if (state.access === access) {
          // Let go so tapping Connect can reach a restarted bridge.
          setTimeout(function () {
            if (state.access !== access || bridge) return;
            dropAccess("Local MIDI bridge disconnected.");
            showConnect();
          }, STATE_CHANGE_DEBOUNCE + 20);
        }
      };
    });
  }

  // A new MIDIAccess when the current one looks empty/stale (common on Android).
  // Goes through the same single-flight guard. Never used from the prompt state,
  // so it cannot reintroduce auto-connect before the user taps.
  function refreshMIDIAccess(reason) {
    if (midiRequest) return midiRequest;
    if (!state.access || !midiSupported() || !isSecure()) {
      return Promise.resolve(state.access);
    }
    // Never re-ask from the prompt or denied states (would skip the tap,
    // or fight a block). Auto-detect and Scan again both go through here.
    if (state.permState === "prompt" || state.permState === "denied") {
      return Promise.resolve(state.access);
    }
    var old = state.access;
    // Connected through the local MIDI bridge: Web MIDI would only fail again.
    if (bridge && old === bridge.access) return Promise.resolve(old);
    var p;
    try {
      p = navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      p = Promise.reject(e);
    }
    midiRequest = p.then(function (access) {
      midiRequest = null;
      if (state.permState === "prompt" || state.permState === "denied") {
        if (access && access !== old) detachAccess(access, null);
        return state.access;
      }
      if (!access) return old;
      if (old && old !== access) detachAccess(old, access);
      state.access = access;
      lastAccessAt = performance.now();
      document.body.classList.add("has-access");
      access.inputs.forEach(function (input) { notePortState(input); });
      hookStateChange(access);
      syncInputs(access);
      debugState.refreshCount++;
      debugState.lastRefreshReason = reason || "refresh";
      debugState.lastRefreshAt = Date.now();
      debugEvent("MIDI access refreshed (" + debugState.lastRefreshReason + ").");
      return access;
    }, function (err) {
      midiRequest = null;
      var name = (err && err.name) || "error";
      debugEvent("MIDI access refresh failed (" + name + ").");
      return old;
    });
    return midiRequest;
  }

  function scanAgain() {
    if (scanInFlight) return;
    if (!state.access) return;
    scanInFlight = true;
    setStatus("warn", "Scanning" + STATUS_DOTS);
    var started = performance.now();
    function finish() {
      var wait = Math.max(0, SCAN_MIN_MS - (performance.now() - started));
      setTimeout(function () {
        scanInFlight = false;
        if (state.access) syncInputs(state.access);
        updateConnectionStatus();
      }, wait);
    }
    syncInputs(state.access);
    if (listInputNames(state.access).length) {
      finish();
      return;
    }
    // Still none: the current MIDIAccess may be stale; ask for a fresh one.
    refreshMIDIAccess("scan again").then(finish, finish);
  }

  function clearAutoDetectTimer() {
    if (autoDetectTimer) {
      clearTimeout(autoDetectTimer);
      autoDetectTimer = null;
    }
  }

  function clearWakeTimer() {
    if (autoDetectWakeTimer) {
      clearTimeout(autoDetectWakeTimer);
      autoDetectWakeTimer = null;
    }
  }

  function stopAutoDetect() {
    clearAutoDetectTimer();
    clearWakeTimer();
  }

  // Eligible to run the silent auto-detect loop (permission already granted,
  // we hold a MIDIAccess, the tab is visible). Does not look at inputs:
  // a device can appear on the current access without a statechange, and
  // the poll still has to attach it and move to Connected.
  function autoDetectEligible() {
    if (!autoDetectEnabled) return false;
    if (document.hidden) return false;
    if (!state.access) return false;
    if (document.body.classList.contains("blocked")) return false;
    if (state.permState === "prompt" || state.permState === "denied") return false;
    if (scanInFlight) return false;
    return true;
  }

  function canAutoDetect() {
    return autoDetectEligible() && listInputNames(state.access).length === 0;
  }

  function scheduleAutoDetect() {
    clearAutoDetectTimer();
    if (!canAutoDetect()) return;
    autoDetectTimer = setTimeout(runAutoDetect, AUTO_ENUMERATE_MS);
  }

  // Cheap re-enumerate of the current MIDIAccess. Every few cycles, ask
  // for a fresh MIDIAccess in case the current one is stale (common on
  // Android). Never shows Scanning… — only a tap on scan again does that.
  function runAutoDetect() {
    autoDetectTimer = null;
    if (!autoDetectEligible()) return;
    if (listInputNames(state.access).length) {
      syncInputs(state.access);
      noteDebugPoll(listInputNames(state.access).length);
      updateConnectionStatus();
      return;
    }
    autoDetectCycles++;
    var refresh = (autoDetectCycles % AUTO_REFRESH_EVERY === 0);
    function after() {
      if (state.access) syncInputs(state.access);
      noteDebugPoll(state.access ? listInputNames(state.access).length : 0);
      updateConnectionStatus();
    }
    if (refresh) refreshMIDIAccess("auto-detect").then(after, after);
    else after();
  }

  // Tab became visible, the page was shown, the window was focused, or
  // a frozen page resumed. Coalesce that burst into one refresh.
  // After a real background (>= 1s hidden, bfcache, or Page Lifecycle
  // resume), always request a fresh MIDIAccess even if the status still
  // says Connected — Android often leaves the old access stale. A
  // trivially short hide while already connected is left alone. An
  // empty access still refreshes so auto-detect can recover. Silent:
  // never shows Scanning….
  function wakeFromBackground() {
    if (document.hidden) {
      stopAutoDetect();
      return;
    }
    clearWakeTimer();
    autoDetectWakeTimer = setTimeout(function () {
      autoDetectWakeTimer = null;
      if (document.hidden) {
        stopAutoDetect();
        return;
      }
      if (state.permState === "prompt" || state.permState === "denied") return;
      if (document.body.classList.contains("blocked")) return;
      if (scanInFlight) return;
      if (!state.access) return;

      var hiddenFor = hiddenAt ? (performance.now() - hiddenAt) : 0;
      var empty = listInputNames(state.access).length === 0;
      var needRefresh;
      if (pendingReconnect) {
        needRefresh = true;
      } else if (!hiddenAt) {
        // Initial load / focus without a hide: don't tear down a live
        // access, and don't stack a refresh on the first requestMIDI.
        needRefresh = empty && (performance.now() - lastAccessAt >= 1000);
      } else if (empty) {
        needRefresh = true;
      } else if (hiddenFor >= HIDDEN_RECONNECT_MIN_MS) {
        needRefresh = true;
      } else {
        needRefresh = false;
      }
      hiddenAt = 0;
      pendingReconnect = false;

      if (!needRefresh) {
        syncInputs(state.access);
        updateConnectionStatus();
        return;
      }
      autoDetectCycles = 0;
      refreshMIDIAccess("returned to the tab").then(function () {
        if (state.access) syncInputs(state.access);
        updateConnectionStatus();
      }, function () {
        if (state.access) updateConnectionStatus();
        else scheduleAutoDetect();
      });
    }, 50);
  }

  // Only one requestMIDIAccess may be in flight. A tap and an automatic
  // connect (permission already granted) share this promise; it is cleared
  // when the request settles so a failure can be retried.
  var midiRequest = null;
  var midiRequestHadGesture = false;

  // The Connect tap: a USB keyboard waiting for its direct link, else the normal MIDI request.
  function connectAction() {
    if (usbPending && window.AplusNative && window.AplusNative.usbConnect) window.AplusNative.usbConnect();
    else requestMIDI(true);
  }

  function requestMIDI(fromGesture) {
    if (!midiSupported() || !isSecure()) {
      // Keep the button tappable so a tap always explains what's wrong.
      setStatus("err", unsupportedReason());
      return;
    }
    // Already holding a MIDIAccess: nothing to ask for.
    if (state.access) return;
    if (fromGesture) {
      midiRequestHadGesture = true;
      var attempt = (state.attempt = (state.attempt || 0) + 1);
      setStatus("warn", "Waiting for permission<span class=\"dots\"><span>.</span><span>.</span><span>.</span></span><br>Tap <strong>Allow</strong> if asked.");
      setTimeout(function () {
        if (state.attempt === attempt && state.connecting && !state.access) {
          setStatus("err", "No answer from the browser.<br><button type=\"button\" class=\"reload-link\">Reload</button> to try again.");
        }
      }, 8000);
    }
    if (midiRequest) return midiRequest;

    state.connecting = true;
    var p;
    try {
      p = navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
      p = Promise.reject(e);
    }
    debugEvent("MIDI access requested.");
    function connected(access) {
      midiRequest = null;
      midiRequestHadGesture = false;
      state.connecting = false;
      state.access = access;
      lastAccessAt = performance.now();
      if (!debugState.accessAt) debugState.accessAt = Date.now();
      debugEvent("MIDI access granted.");
      notePermission("granted");
      // Plugging and unplugging are picked up automatically from here on,
      // so the Connect button has nothing left to do.
      document.body.classList.add("has-access");
      access.inputs.forEach(function (input) { notePortState(input); });
      hookStateChange(access);
      syncInputs(access);
      updateConnectionStatus();
      return access;
    }
    midiRequest = p.then(connected, function (err) {
      if (err && err.name === "InvalidStateError") {
        return connectBridge().then(function (access) {
          connected(access);
          logEvent("Connected via local MIDI bridge.");
          return access;
        }, function () {
          return failed(err);
        });
      }
      return failed(err);
    });
    return midiRequest;

    function failed(err) {
      var showedGesture = midiRequestHadGesture;
      midiRequest = null;
      midiRequestHadGesture = false;
      state.connecting = false;
      var failName = (err && err.name) || "error";
      debugEvent("MIDI access failed (" + failName + ").");
      if (!showedGesture) return; // a silent auto-try failing is not news
      var name = (err && err.name) || "";
      var msg = (err && err.message) || String(err);
      if (name === "NotAllowedError" || name === "SecurityError") {
        notePermission("denied");
        showBlocked();
      } else {
        setStatus("err", "Couldn't open MIDI: " + escapeHtml(name + (msg ? (": " + msg) : "")) + ".", true);
      }
    }
  }

  // Tapping can't undo a block, so hide the button and say where to fix it.
  function showBlocked() {
    // Tapping can't undo a block, so this is a message, not a connect control.
    document.body.classList.add("blocked");
    setStatus("err", "MIDI " + (DENIED_WORD === "blocked" ? "is blocked" : "isn't allowed") + " for this site.<br>Allow MIDI in " + BROWSER_POSSESSIVE + " site settings.");
  }

  // React to the MIDI permission: connect when it is (or becomes) granted,
  // explain when it is blocked, and offer the button again if it is reset.
  // Driven by the permission's change event, plus a re-check when the page
  // becomes visible again (coming back from settings), for browsers that
  // don't fire the change event. Permission itself is not polled.
  // Let go of MIDI completely, e.g. after the site's MIDI setting was removed
  // or blocked. The page then behaves as on a first visit.
  function dropAccess(reason) {
    stopAutoDetect();
    autoDetectCycles = 0;
    var access = state.access;
    if (!access) return;
    detachAccess(access, null);
    attachedInputs = [];
    Object.keys(state.held).forEach(function (n) { noteOff(parseInt(n, 10), 0, 1, "midi"); });
    state.access = null;
    state.portStates = {};
    document.body.classList.remove("has-access", "is-connected");
    releaseWakeLock();
    if (reason) logEvent(reason);
    debugEvent("MIDI access dropped.");
  }

  function showFirstVisit() {
    showConnect();
  }

  var BROWSER_NAME = (function () {
    if (navigator.brave && typeof navigator.brave.isBrave === "function") return "Brave";
    var ua = navigator.userAgent || "";
    var checks = [
      [/SamsungBrowser\//, "Samsung Internet"],
      [/EdgA?\/|EdgiOS\//, "Edge"],
      [/OPR\/|OPT\/|Opera/, "Opera"],
      [/Vivaldi\//, "Vivaldi"],
      [/YaBrowser\//, "Yandex"],
      [/DuckDuckGo\//, "DuckDuckGo"],
      [/Firefox\/|FxiOS\//, "Firefox"],
      [/Chrome\/|CriOS\//, "Chrome"],
      [/Safari\//, "Safari"]
    ];
    for (var i = 0; i < checks.length; i++) if (checks[i][0].test(ua)) return checks[i][1];
    return "";
  })();
  var BROWSER_POSSESSIVE = BROWSER_NAME ? BROWSER_NAME + "'s" : "the browser's";
  // Chromium browsers (Chrome 144+ on Android, desktop Page Info since ~94, and
  // Brave, Edge, Samsung Internet, Opera, Vivaldi) label a denied site
  // "Not allowed". Firefox still says "Blocked".
  var DENIED_WORD = BROWSER_NAME === "Firefox" ? "blocked" : "not allowed";

  var PERM_TEXT = {
    granted: "MIDI permission: allowed",
    denied: "MIDI permission: " + DENIED_WORD,
    prompt: "MIDI permission: not set"
  };

  // Log the permission only when it actually changes (the first reading counts).
  function notePermission(permState) {
    if (!PERM_TEXT[permState] || state.permState === permState) return;
    state.permState = permState;
    logEvent(PERM_TEXT[permState]);
  }

  function applyPermission(permState) {
    notePermission(permState);
    if (permState === "granted") {
      markBootDecided();
      document.body.classList.remove("blocked");
      if (!state.access) requestMIDI(false);
    } else if (permState === "denied") {
      markBootDecided();
      dropAccess();
      showBlocked();
    } else if (permState === "prompt") {
      // A tap is needed: first visit, or the setting was cleared.
      markBootDecided();
      // A live local MIDI bridge connection doesn't depend on the browser's MIDI permission.
      if (bridge && state.access === bridge.access) return;
      if (state.access || document.body.classList.contains("blocked")) dropAccess();
      showFirstVisit();
    }
  }

  function checkPermission() {
    // The Android app needs no MIDI permission.
    if (window.AplusNative) {
      applyPermission("granted");
      return;
    }
    if (!navigator.permissions || !navigator.permissions.query) {
      // Can't tell whether MIDI is already allowed: a tap is needed.
      markBootDecided();
      showFirstVisit();
      return;
    }
    navigator.permissions.query({ name: "midi", sysex: false }).then(function (res) {
      if (!res) {
        markBootDecided();
        showFirstVisit();
        return;
      }
      applyPermission(res.state);
      if (!state.permWatch) {
        state.permWatch = res;
        var onChange = function () { applyPermission(res.state); };
        if (res.addEventListener) res.addEventListener("change", onChange);
        else res.onchange = onChange;
      }
    }).catch(function () {
      // Unknown permission name: wait for a tap, don't auto-request MIDI.
      markBootDecided();
      showFirstVisit();
    });
  }

  /* ---------- wake lock ---------- */

  function requestWakeLock() {
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") return;
    navigator.wakeLock.request("screen").then(function (lock) {
      state.wakeLock = lock;
      lock.addEventListener("release", function () {
        if (state.wakeLock === lock) state.wakeLock = null;
      });
    }).catch(function () { /* optional */ });
  }

  function releaseWakeLock() {
    if (state.wakeLock) {
      try { state.wakeLock.release(); } catch (e) {}
      state.wakeLock = null;
    }
  }

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      onPageHidden();
    } else {
      debugState.lastReturnAt = Date.now();
      debugEvent("Page visible.");
      checkPermission();
      wakeFromBackground();
    }
    if (document.visibilityState === "visible" && state.access && listInputNames(state.access).length) {
      requestWakeLock();
    }
  });
  window.addEventListener("pageshow", function (e) {
    if (e && e.persisted) pendingReconnect = true;
    wakeFromBackground();
  });
  window.addEventListener("focus", function () { wakeFromBackground(); });
  // Page Lifecycle API: Android often freezes the tab without a long
  // visible hidden period; resume means the access may be stale.
  document.addEventListener("freeze", function () { onPageHidden(); });
  document.addEventListener("resume", function () {
    pendingReconnect = true;
    wakeFromBackground();
  });

  /* ---------- landscape: keep the keys sized to the first screen, let the page scroll ---------- */

  var landscapeMq = window.matchMedia("(orientation: landscape) and (max-height: 540px)");
  function fitLandscapeKeys() {
    var body = document.body;
    body.style.removeProperty("--kbh");
    if (!landscapeMq.matches) return;
    body.classList.add("measuring");
    var h = document.querySelector(".kb-wrap").getBoundingClientRect().height;
    body.classList.remove("measuring");
    body.style.setProperty("--kbh", Math.round(h) + "px");
  }
  fitLandscapeKeys();
  window.addEventListener("resize", fitLandscapeKeys);
  if (landscapeMq.addEventListener) landscapeMq.addEventListener("change", fitLandscapeKeys);


  /* ---------- sound output (Web Audio, local synth, no network) ---------- */

  var audio = {
    ctx: null,
    master: null,
    chain: null,
    profile: "full-range",
    enabled: false,
    volume: DEFAULT_SOUND_VOLUME,
    voice: DEFAULT_VOICE,
    voices: {},
    supported: !!(window.AudioContext || window.webkitAudioContext)
  };

  function loadSoundPref() {
    try {
      var v = JSON.parse(localStorage.getItem(SOUND_STORE_KEY) || "null");
      if (v && typeof v === "object") {
        if (typeof v.on === "boolean") audio.enabled = v.on;
        if (typeof v.volume === "number" && isFinite(v.volume)) {
          audio.volume = Math.max(0, Math.min(1, v.volume));
        }
        if (typeof v.voice === "string" && isValidVoice(v.voice)) audio.voice = v.voice;
        if (typeof v.sampleId === "string") sampleLib.pendingId = v.sampleId;
      }
    } catch (e) {}
  }

  function saveSoundPref() {
    try {
      localStorage.setItem(SOUND_STORE_KEY, JSON.stringify({ on: audio.enabled, volume: audio.volume, voice: audio.voice,
        sampleId: audio.voice === SAMPLE_VOICE_ID && !sampleLib.draftActive ? sampleLib.activeId : null }));
    } catch (e) {}
  }

  function isValidVoice(id) {
    return id === SAMPLE_VOICE_ID || !!VOICE_PRESETS[id];
  }

  function voicePreset(id) {
    return VOICE_PRESETS[id || audio.voice] || VOICE_PRESETS[DEFAULT_VOICE];
  }

  function midiToFreq(n) {
    return 440 * Math.pow(2, (n - 69) / 12);
  }

  function soundProfile(id) {
    return SOUND_PROFILES[id || audio.profile] || SOUND_PROFILES["full-range"];
  }

  function detectSoundProfileId() {
    var coarse = false;
    try {
      coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
    } catch (e) {}
    var w = (window.screen && screen.width) || window.innerWidth || 0;
    var h = (window.screen && screen.height) || window.innerHeight || 0;
    var shortEdge = Math.min(w, h);
    var longEdge = Math.max(w, h);
    var small = shortEdge <= 600 || (shortEdge <= 1024 && longEdge <= 1366 && longEdge / shortEdge <= 1.45);
    return (coarse || small) ? "small-speaker" : "full-range";
  }

  // Taper low-note colour to 0 between C3 and boostEnd so mid/high notes stay even.
  function fadeLow(note, end) {
    if (note >= end) return 0;
    if (note <= 48) return 1;
    var t = (note - 48) / (end - 48);
    return 1 - t * t * (3 - 2 * t);
  }

  function mixNorm(note, profile, voice) {
    var refVoice = VOICE_PRESETS[DEFAULT_VOICE];
    var refOscs = (refVoice && refVoice.oscs) || [];
    var ref = 0, ri, ra;
    for (ri = 0; ri < refOscs.length; ri++) { ra = refOscs[ri].level || 0; ref += ra * ra; }
    var power = 0;
    var fade = fadeLow(note, profile.boostEnd);
    var oscs = (voice && voice.oscs) || refOscs;
    var i, a;
    for (i = 0; i < oscs.length; i++) {
      a = oscs[i].level || 0;
      power += a * a;
    }
    if (!voice || voice.useProfileHarmonics !== false) {
      for (i = 0; i < 3; i++) {
        a = (profile.harmonics[i] || 0) * fade;
        power += a * a;
      }
    }
    return Math.sqrt(ref / Math.max(power, 1e-6));
  }

  function setChainParams(chain, profile, volume) {
    if (!chain) return;
    chain.highpass.frequency.value = profile.highpassHz || 20;
    var c = profile.compressor;
    chain.compressor.threshold.value = c.threshold;
    chain.compressor.knee.value = c.knee;
    chain.compressor.ratio.value = c.ratio;
    chain.compressor.attack.value = c.attack;
    chain.compressor.release.value = c.release;
    chain.master.gain.value = volume;
  }

  function buildMasterChain(ctx, profile, dest, volume) {
    var input = ctx.createGain();
    var highpass = ctx.createBiquadFilter();
    highpass.type = "highpass";
    highpass.Q.value = 0.7;
    var compressor = ctx.createDynamicsCompressor();
    var master = ctx.createGain();
    input.connect(highpass);
    highpass.connect(compressor);
    compressor.connect(master);
    master.connect(dest);
    var chain = { input: input, highpass: highpass, compressor: compressor, master: master };
    setChainParams(chain, profile, volume);
    return chain;
  }

  function applySoundProfile(id) {
    audio.profile = SOUND_PROFILES[id] ? id : detectSoundProfileId();
    setChainParams(audio.chain, soundProfile(), audio.volume);
    nativeProfileSet = true;
    syncNativeSound();
    return audio.profile;
  }

  function refreshSoundProfile() {
    var prev = audio.profile;
    applySoundProfile(detectSoundProfileId());
    if (audio.profile !== prev && debugState.open) renderDebug();
    return audio.profile;
  }

  function ensureAudio() {
    if (!soundDataReady) return null;
    if (!audio.supported) return null;
    applySoundProfile();
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!audio.ctx) {
      try {
        audio.ctx = new AC({ latencyHint: "interactive" });
      } catch (e) {
        try { audio.ctx = new AC(); } catch (e2) { return null; }
      }
      try {
        audio.chain = buildMasterChain(audio.ctx, soundProfile(), audio.ctx.destination, audio.volume);
        audio.master = audio.chain.master;
      } catch (e) {
        audio.ctx = null;
        audio.master = null;
        audio.chain = null;
        return null;
      }
    } else if (!audio.chain) {
      try {
        audio.chain = buildMasterChain(audio.ctx, soundProfile(), audio.ctx.destination, audio.volume);
        audio.master = audio.chain.master;
      } catch (e) {
        return audio.ctx;
      }
    }
    if (audio.ctx.state === "suspended") {
      try {
        var p = audio.ctx.resume();
        if (p && typeof p.then === "function") {
          p.then(function () {
            if (audio.enabled && audio.ctx && audio.ctx.state === "running") startHeldVoices();
          }, function () {});
        }
      } catch (e) {}
    }
    if (audio.master) {
      try { audio.master.gain.setTargetAtTime(audio.volume, audio.ctx.currentTime, 0.02); } catch (e) {
        audio.master.gain.value = audio.volume;
      }
    }
    return audio.ctx;
  }

  function stopVoice(note, immediate) {
    var voice = audio.voices[note];
    if (!voice) return;
    delete audio.voices[note];
    var ctx = audio.ctx;
    var oscs = voice.oscs || [];
    var gain = voice.gain;
    try {
      if (!ctx || immediate) {
        if (gain) gain.gain.value = 0;
        oscs.forEach(function (o) { try { o.stop(); } catch (e) {} });
        if (gain) try { gain.disconnect(); } catch (e) {}
        if (voice.filter) try { voice.filter.disconnect(); } catch (e) {}
        if (voice.shelf) try { voice.shelf.disconnect(); } catch (e) {}
        return;
      }
      var t = ctx.currentTime;
      var rel = voice.release != null ? voice.release : 0.18;
      var pad = voice.stopPad != null ? voice.stopPad : 0.04;
      var wait = voice.disconnectMs != null ? voice.disconnectMs : 280;
      gain.gain.cancelScheduledValues(t);
      var cur = gain.gain.value;
      if (!(cur > 0.0001)) cur = 0.0001;
      gain.gain.setValueAtTime(cur, t);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + rel);
      var stopAt = t + rel + pad;
      oscs.forEach(function (o) { try { o.stop(stopAt); } catch (e) {} });
      setTimeout(function () {
        try { gain.disconnect(); } catch (e) {}
        try { if (voice.filter) voice.filter.disconnect(); } catch (e) {}
        try { if (voice.shelf) voice.shelf.disconnect(); } catch (e) {}
      }, wait);
    } catch (e) {
      oscs.forEach(function (o) { try { o.stop(); } catch (err) {} });
    }
  }

  function silenceAll(suspend) {
    releaseNativeTaps();
    Object.keys(audio.voices).forEach(function (n) { stopVoice(parseInt(n, 10), true); });
    audio.voices = {};
    if (suspend && audio.ctx && audio.ctx.state === "running") {
      try { audio.ctx.suspend(); } catch (e) {}
    }
  }

  function startVoiceOn(ctx, dest, note, vel, t, profile, track, voiceId) {
    var voiceDef = voicePreset(voiceId);
    var v = Math.max(0.06, Math.min(1, (vel || 0) / 127));
    var freq = midiToFreq(note);
    var filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    var f = voiceDef.filter;
    var cutoff = f.base + v * f.vel;
    filter.frequency.setValueAtTime(cutoff, t);
    if (f.sweepTime > 0 && f.sweep !== 1) {
      try { filter.frequency.exponentialRampToValueAtTime(Math.max(f.minEnd, cutoff * f.sweep), t + f.sweepTime); } catch (e) {}
    }
    filter.Q.value = f.q;
    var boostDb = profile.boostDb * fadeLow(note, profile.boostEnd);
    var shelf = null;
    var tail = filter;
    if (boostDb) {
      shelf = ctx.createBiquadFilter();
      shelf.type = "lowshelf";
      shelf.frequency.value = profile.shelfHz;
      shelf.gain.value = boostDb;
      filter.connect(shelf);
      tail = shelf;
    }
    var peak = profile.peak * v * mixNorm(note, profile, voiceDef) * Math.pow(10, -boostDb / 20);
    if (voiceDef.gainScale) peak *= voiceDef.gainScale;
    var gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(peak, t + voiceDef.env.attack);
    if (!voiceDef.sustain) {
      try {
        var points = voiceDef.env.points || [];
        var i, level;
        for (i = 0; i < points.length; i++) {
          level = points[i][0] === 0 ? 0.0001 : Math.max(0.0001, peak * points[i][0]);
          gain.gain.exponentialRampToValueAtTime(level, t + points[i][1]);
        }
      } catch (e) {}
    }
    tail.connect(gain);
    gain.connect(dest);
    function makeOsc(type, detune, level, mul) {
      if (!level) return null;
      var o = ctx.createOscillator();
      var g = ctx.createGain();
      o.type = type;
      o.frequency.value = freq * (mul || 1);
      o.detune.value = detune;
      g.gain.value = level;
      o.connect(g);
      g.connect(filter);
      o.start(t);
      return o;
    }
    var oscs = [];
    var o, h, spec;
    for (h = 0; h < voiceDef.oscs.length; h++) {
      spec = voiceDef.oscs[h];
      o = makeOsc(spec.type, spec.detune, spec.level, spec.mul);
      if (o) oscs.push(o);
    }
    if (voiceDef.useProfileHarmonics !== false) {
      var fade = fadeLow(note, profile.boostEnd);
      for (h = 0; h < 3; h++) {
        o = makeOsc("sine", 0, (profile.harmonics[h] || 0) * fade, h + 2);
        if (o) oscs.push(o);
      }
    }
    var voice = { oscs: oscs, gain: gain, filter: filter, shelf: shelf,
      release: voiceDef.release, stopPad: voiceDef.stopPad, disconnectMs: voiceDef.disconnectMs };
    if (track) audio.voices[note] = voice;
    return voice;
  }

  /* ---------- recorded sample voice (local-only IndexedDB) ---------- */

  var sampleState = { pcm: null, buffer: null, bufferCtx: null, status: "No saved samples yet" };
  var sampleRec = {
    holding: false, pointerId: null, keyDown: false,
    requesting: false, recording: false, native: false,
    stream: null, recorder: null, chunks: [], timer: 0, startedAt: 0
  };
  var sampleEls = {
    record: document.getElementById("play-sample-record"),
    clear: document.getElementById("play-sample-clear"),
    save: document.getElementById("play-sample-save"),
    del: document.getElementById("play-sample-delete"),
    rename: document.getElementById("play-sample-rename"),
    status: document.getElementById("play-sample-status"),
    list: document.getElementById("play-samples-list"),
    empty: document.getElementById("play-samples-empty"),
    nameRow: document.getElementById("play-sample-name-row"),
    name: document.getElementById("play-sample-name"),
    nameCancel: document.getElementById("play-sample-name-cancel")
  };
  // Saved samples live in IndexedDB only. draft is an unsaved recording; activeId is the saved sample in use.
  var sampleLib = { list: [], draft: null, activeId: null, pendingId: null, loaded: false };
  // What the inline Name row is for: null (closed), "save" (new draft), or "rename" (saved sample).
  var sampleNameMode = null;

  function samplePlaybackRate(midiNote) {
    return Math.pow(2, (midiNote - SAMPLE_REF_NOTE) / 12);
  }

  // Find non-silent [start, end) sample indices with a small pre-roll so attacks stay crisp.
  // Onset is judged on short-window RMS energy relative to the recording's own noise floor,
  // and must last a few ms, so room noise and brief button-tap clicks before the note are skipped.
  function trimSampleBounds(samples, sampleRate, opts) {
    var len = samples ? samples.length : 0;
    if (!len || !(sampleRate > 0)) return { start: 0, end: 0 };
    opts = opts || {};
    var baseThresh = opts.threshold != null ? opts.threshold : 0.015;
    var preRollMs = opts.preRollMs != null ? opts.preRollMs : 2;
    var postRollMs = opts.postRollMs != null ? opts.postRollMs : 30;
    var peak = 0, i, a;
    for (i = 0; i < len; i++) {
      a = samples[i] < 0 ? -samples[i] : samples[i];
      if (a > peak) peak = a;
    }
    if (peak <= 0) return { start: 0, end: 0 };

    // 5 ms RMS frames every 1 ms, from prefix sums of squares.
    var win = Math.max(1, Math.round(0.005 * sampleRate));
    var hop = Math.max(1, Math.round(0.001 * sampleRate));
    var sq = new Float64Array(len + 1);
    for (i = 0; i < len; i++) sq[i + 1] = sq[i] + samples[i] * samples[i];
    var frameCount = Math.max(1, Math.ceil(len / hop));
    var rms = new Float64Array(frameCount);
    var peakRms = 0, f, s, e;
    for (f = 0; f < frameCount; f++) {
      s = f * hop;
      e = Math.min(len, s + win);
      rms[f] = e > s ? Math.sqrt((sq[e] - sq[s]) / (e - s)) : 0;
      if (rms[f] > peakRms) peakRms = rms[f];
    }
    if (peakRms <= 0) return { start: 0, end: 0 };
    var sorted = Array.prototype.slice.call(rms).sort(function (x, y) { return x - y; });
    var noiseFloor = sorted[Math.floor(0.2 * (frameCount - 1))];

    var onsetThresh;
    if (peakRms < baseThresh) onsetThresh = peakRms * 0.25;
    else onsetThresh = Math.min(peakRms * 0.5, Math.max(noiseFloor * 3.5, peakRms * 0.14, baseThresh));

    var minSustainFrames = Math.min(6, frameCount);
    var onsetFrame = -1, firstAbove = -1, run = 0;
    for (f = 0; f < frameCount; f++) {
      if (rms[f] >= onsetThresh) {
        if (firstAbove < 0) firstAbove = f;
        run++;
        if (run >= minSustainFrames) { onsetFrame = f - run + 1; break; }
      } else run = 0;
    }
    if (onsetFrame < 0) onsetFrame = firstAbove;
    if (onsetFrame < 0) return { start: 0, end: 0 };

    // Refine to the rising edge: walk back from the end of the onset frame's window.
    var edgeThresh = Math.max(noiseFloor * 1.8, peak * 0.04);
    var onsetSample = onsetFrame * hop;
    var back = Math.max(win, Math.round(0.008 * sampleRate));
    var from = Math.min(len - 1, onsetSample + win - 1);
    var limit = Math.max(0, onsetSample - back);
    // Nothing below the edge level before the onset (e.g. a tone that starts at sample 0): keep the onset frame.
    // Samples under the edge level before any loud one (a zero crossing, or an edge level above the peak) are skipped.
    var edge = onsetSample, loud = false;
    for (i = from; i >= limit; i--) {
      a = samples[i] < 0 ? -samples[i] : samples[i];
      if (a >= edgeThresh) loud = true;
      else if (loud) { edge = i + 1; break; }
    }
    if (loud && edge === onsetSample && i < limit) edge = limit;

    // Tail: last frame above a gentler threshold, refined to its last sample above it.
    var tailThresh = Math.min(peakRms * 0.25, Math.max(noiseFloor * 2.0, peakRms * 0.03, 0.008));
    var lastFrame = frameCount - 1;
    for (f = frameCount - 1; f >= onsetFrame; f--) {
      if (rms[f] >= tailThresh) { lastFrame = f; break; }
    }
    var last = Math.min(len - 1, lastFrame * hop + win - 1);
    for (i = last; i >= onsetSample; i--) {
      a = samples[i] < 0 ? -samples[i] : samples[i];
      if (a >= tailThresh) { last = i; break; }
    }

    var pre = Math.round(preRollMs * sampleRate / 1000);
    var post = Math.round(postRollMs * sampleRate / 1000);
    var start = Math.max(0, edge - pre);
    var end = Math.min(len, last + 1 + post);
    return end > start ? { start: start, end: end } : { start: 0, end: 0 };
  }

  function trimAudioBuffer(buf) {
    if (!buf || !buf.length || !buf.numberOfChannels) return null;
    var nCh = buf.numberOfChannels, len = buf.length, sr = buf.sampleRate;
    var env = new Float32Array(len);
    var c, i, chData, a;
    for (c = 0; c < nCh; c++) {
      chData = buf.getChannelData(c);
      for (i = 0; i < len; i++) {
        a = chData[i] < 0 ? -chData[i] : chData[i];
        if (a > env[i]) env[i] = a;
      }
    }
    var bounds = trimSampleBounds(env, sr);
    var outLen = bounds.end - bounds.start;
    if (outLen <= 0) return null;
    var channels = [];
    for (c = 0; c < nCh; c++) {
      channels.push(buf.getChannelData(c).slice(bounds.start, bounds.end));
    }
    return { channels: channels, sampleRate: sr, duration: outLen / sr };
  }

  function sampleBufferFor(ctx) {
    if (!ctx || !sampleState.pcm || !sampleState.pcm.channels || !sampleState.pcm.channels.length) return null;
    if (sampleState.buffer && sampleState.bufferCtx === ctx) return sampleState.buffer;
    var rec = sampleState.pcm;
    var len = rec.channels[0].length;
    if (!len) return null;
    var buf = ctx.createBuffer(rec.channels.length, len, rec.sampleRate);
    for (var c = 0; c < rec.channels.length; c++) {
      var arr = rec.channels[c] instanceof Float32Array ? rec.channels[c] : new Float32Array(rec.channels[c]);
      buf.copyToChannel(arr, c);
    }
    sampleState.buffer = buf;
    sampleState.bufferCtx = ctx;
    return buf;
  }

  function startSampleVoice(ctx, dest, note, vel, t, track) {
    var buf = sampleBufferFor(ctx);
    if (!buf) return null;
    var v = Math.max(0.06, Math.min(1, (vel || 0) / 127));
    var src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.setValueAtTime(samplePlaybackRate(note), t);
    var gain = ctx.createGain();
    var peak = 0.85 * v;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(peak, t + 0.003);
    src.connect(gain);
    gain.connect(dest);
    src.start(t);
    var voice = { oscs: [src], gain: gain, filter: null, shelf: null, release: 0.08, stopPad: 0.02, disconnectMs: 160 };
    src.onended = function () {
      if (track && audio.voices[note] === voice) delete audio.voices[note];
      try { gain.disconnect(); } catch (e) {}
    };
    if (track) audio.voices[note] = voice;
    return voice;
  }

  function formatSampleDuration(sec) {
    return (Math.round(sec * 10) / 10).toFixed(1) + "s";
  }

  function setSampleStatus(text) {
    sampleState.status = text;
    if (sampleEls.status) sampleEls.status.textContent = text;
  }


  function openSampleDb() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === "undefined") { reject(new Error("IndexedDB unavailable")); return; }
      try {
        var req = indexedDB.open(SAMPLE_DB_NAME, 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains(SAMPLE_STORE_NAME)) db.createObjectStore(SAMPLE_STORE_NAME);
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error || new Error("IndexedDB open failed")); };
      } catch (e) { reject(e); }
    });
  }

  function idbSampleTx(mode, run) {
    return openSampleDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SAMPLE_STORE_NAME, mode);
        var out = run(tx.objectStore(SAMPLE_STORE_NAME));
        tx.oncomplete = function () { try { db.close(); } catch (e) {} resolve(out && out.result !== undefined ? out.result : undefined); };
        tx.onerror = function () { try { db.close(); } catch (e) {} reject(tx.error); };
      });
    });
  }

  function sampleChannels(rec) {
    var ch = rec && (rec.pcm || rec.channels);
    return ch && ch.length && ch[0] && ch[0].length ? ch : null;
  }

  function normalizeSavedSample(rec, key) {
    var ch = sampleChannels(rec);
    if (!ch || !(rec.sampleRate > 0)) return null;
    var channels = [];
    for (var i = 0; i < ch.length; i++) channels.push(ch[i] instanceof Float32Array ? ch[i] : new Float32Array(ch[i]));
    return {
      id: String(rec.id || key),
      name: typeof rec.name === "string" && rec.name ? rec.name : "",
      sampleRate: rec.sampleRate,
      pcm: channels,
      duration: rec.duration > 0 ? rec.duration : channels[0].length / rec.sampleRate,
      createdAt: rec.createdAt || 0
    };
  }

  function nextSampleName(list) {
    var used = {}, n = 1;
    list.forEach(function (s) { used[s.name] = true; });
    while (used["Sample " + n]) n++;
    return "Sample " + n;
  }

  // Reads all saved samples. An older single sample (key "main", no id) becomes "Sample 1".
  function idbLoadSamples() {
    return openSampleDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(SAMPLE_STORE_NAME, "readonly");
        var store = tx.objectStore(SAMPLE_STORE_NAME);
        var keysReq = store.getAllKeys();
        var valsReq = store.getAll();
        tx.oncomplete = function () {
          try { db.close(); } catch (e) {}
          var keys = keysReq.result || [], vals = valsReq.result || [], list = [], legacy = null;
          for (var i = 0; i < vals.length; i++) {
            if (keys[i] === SAMPLE_KEY && !(vals[i] && vals[i].id)) { legacy = vals[i]; continue; }
            var s = normalizeSavedSample(vals[i], keys[i]);
            if (s) list.push(s);
          }
          list.sort(function (a, b) { return (a.createdAt - b.createdAt) || (a.name < b.name ? -1 : 1); });
          resolve({ list: list, legacy: legacy });
        };
        tx.onerror = function () { try { db.close(); } catch (e) {} reject(tx.error); };
      });
    }).catch(function () { return { list: [], legacy: null }; });
  }

  function idbPutSample(s) {
    return idbSampleTx("readwrite", function (store) {
      store.put({ id: s.id, name: s.name, sampleRate: s.sampleRate, pcm: s.pcm, duration: s.duration, createdAt: s.createdAt }, s.id);
    });
  }

  function idbRemoveSample(id) {
    return idbSampleTx("readwrite", function (store) { store.delete(id); }).catch(function () {});
  }

  function findSavedSample(id) {
    for (var i = 0; i < sampleLib.list.length; i++) if (sampleLib.list[i].id === id) return sampleLib.list[i];
    return null;
  }

  function savedAsPcm(s) {
    return { channels: s.pcm, sampleRate: s.sampleRate, duration: s.duration };
  }

  function setActivePcm(rec) {
    sampleState.pcm = rec;
    sampleState.buffer = null;
    sampleState.bufferCtx = null;
  }

  function renderSamplesList() {
    var list = sampleEls.list;
    if (list) {
      list.textContent = "";
      sampleLib.list.forEach(function (s) {
        var label = document.createElement("label");
        label.title = "Play this saved sample across the keyboard.";
        var input = document.createElement("input");
        input.type = "radio";
        input.name = "play-samples";
        input.value = s.id;
        var on = sampleLib.activeId === s.id && audio.voice === SAMPLE_VOICE_ID && !sampleLib.draftActive;
        input.checked = on;
        input.setAttribute("aria-pressed", on ? "true" : "false");
        label.appendChild(input);
        label.appendChild(document.createTextNode(" " + s.name));
        input.addEventListener("change", function () { if (input.checked) selectSavedSample(s.id); });
        list.appendChild(label);
      });
    }
    if (sampleEls.empty) sampleEls.empty.hidden = sampleLib.list.length > 0;
  }

  function syncSampleUI() {
    var draft = !!sampleLib.draft;
    var savedActive = !!(sampleLib.activeId && audio.voice === SAMPLE_VOICE_ID && !sampleLib.draftActive);
    if (sampleNameMode === "save" && !draft) sampleNameMode = null;
    if (sampleNameMode === "rename" && !savedActive) sampleNameMode = null;
    if (!sampleNameMode && sampleEls.nameRow) sampleEls.nameRow.hidden = true;
    // While the Name row is open in draft-save mode, its own Save replaces the actions-row Save.
    if (sampleEls.save) sampleEls.save.hidden = !draft || !!sampleNameMode;
    if (sampleEls.clear) { sampleEls.clear.hidden = !draft; sampleEls.clear.disabled = !draft; }
    if (sampleEls.rename) sampleEls.rename.hidden = !savedActive;
    if (sampleEls.del) sampleEls.del.hidden = !savedActive;
    if (sampleEls.record) {
      sampleEls.record.classList.toggle("recording", !!sampleRec.recording);
      sampleEls.record.textContent = sampleRec.recording ? "Recording…" : "Hold to record";
      sampleEls.record.setAttribute("aria-pressed", sampleRec.recording ? "true" : "false");
    }
    if (sampleEls.status) sampleEls.status.textContent = sampleState.status;
    renderSamplesList();
  }

  function rememberSampleSelection() {
    saveSoundPref();
  }

  // A finished recording becomes the unsaved draft and plays right away.
  function applySamplePcm(rec) {
    if (!rec) return Promise.resolve();
    sampleLib.draft = rec;
    sampleLib.draftActive = true;
    sampleLib.activeId = null;
    setActivePcm(rec);
    setSampleStatus("Recorded (" + formatSampleDuration(rec.duration) + ") — tap Save to keep");
    setVoice(SAMPLE_VOICE_ID);
    // Show the Name row right away, without focusing it, so the keyboard stays free for trying the draft.
    openNameRow(false);
    return Promise.resolve();
  }

  function activateDraft() {
    if (!sampleLib.draft) return;
    sampleLib.draftActive = true;
    sampleLib.activeId = null;
    setActivePcm(sampleLib.draft);
    setVoice(SAMPLE_VOICE_ID);
    syncSampleUI();
  }

  function clearDraft() {
    if (!sampleLib.draft) return;
    var wasActive = sampleLib.draftActive;
    sampleLib.draft = null;
    sampleLib.draftActive = false;
    closeNameRow();
    if (wasActive) {
      setActivePcm(null);
      setVoice(lastSynthVoice);
    }
    setSampleStatus(sampleLib.list.length ? "Recording discarded" : "No saved samples yet");
    syncSampleUI();
  }

  function selectSavedSample(id) {
    var s = findSavedSample(id);
    if (!s) return;
    closeNameRow();
    sampleLib.draftActive = false;
    sampleLib.activeId = id;
    setActivePcm(savedAsPcm(s));
    setVoice(SAMPLE_VOICE_ID);
    setSampleStatus(s.name + " (" + formatSampleDuration(s.duration) + ")");
    syncSampleUI();
  }

  function closeNameRow() {
    sampleNameMode = null;
    if (sampleEls.nameRow) sampleEls.nameRow.hidden = true;
  }

  function focusNameInput() {
    try { sampleEls.name.focus(); sampleEls.name.select(); } catch (e) {}
  }

  function openNameRow(focus) {
    if (!sampleLib.draft || !sampleEls.nameRow || !sampleEls.name) return;
    sampleNameMode = "save";
    sampleEls.name.value = nextSampleName(sampleLib.list);
    sampleEls.nameRow.hidden = false;
    syncSampleUI();
    if (focus) focusNameInput();
  }

  function openRenameRow() {
    var s = findSavedSample(sampleLib.activeId);
    if (!s || !sampleEls.nameRow || !sampleEls.name) return;
    sampleNameMode = "rename";
    sampleEls.name.value = s.name;
    sampleEls.nameRow.hidden = false;
    syncSampleUI();
    focusNameInput();
  }

  function renameActiveSample(name) {
    var s = findSavedSample(sampleLib.activeId);
    if (!s || sampleNameMode !== "rename") return Promise.resolve();
    s.name = String(name || "").trim() || s.name;
    closeNameRow();
    setSampleStatus("Renamed to “" + s.name + "”");
    syncSampleUI();
    return idbPutSample(s).catch(function () {});
  }

  function saveDraft(name) {
    var draft = sampleLib.draft;
    if (!draft) return Promise.resolve();
    name = String(name || "").trim() || nextSampleName(sampleLib.list);
    var s = {
      id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      name: name,
      sampleRate: draft.sampleRate,
      pcm: draft.channels,
      duration: draft.duration,
      createdAt: Date.now()
    };
    sampleLib.list.push(s);
    sampleLib.draft = null;
    sampleLib.draftActive = false;
    closeNameRow();
    return idbPutSample(s).catch(function () {}).then(function () {
      selectSavedSample(s.id);
      setSampleStatus("Saved \u201c" + s.name + "\u201d (" + formatSampleDuration(s.duration) + ")");
      syncSampleUI();
    });
  }

  function deleteActiveSample() {
    var id = sampleLib.activeId;
    if (!id || audio.voice !== SAMPLE_VOICE_ID) return Promise.resolve();
    sampleLib.list = sampleLib.list.filter(function (s) { return s.id !== id; });
    sampleLib.activeId = null;
    closeNameRow();
    if (sampleLib.draft) {
      activateDraft();
    } else {
      setActivePcm(null);
      setVoice(lastSynthVoice);
    }
    setSampleStatus("Sample deleted");
    syncSampleUI();
    return idbRemoveSample(id);
  }

  function clearSavedSample() {
    clearDraft();
    return Promise.resolve();
  }

  function loadSampleLibrary() {
    return idbLoadSamples().then(function (res) {
      sampleLib.list = res.list;
      var legacy = res.legacy ? normalizeSavedSample(res.legacy, SAMPLE_KEY) : null;
      var migrated = Promise.resolve(false);
      if (legacy) {
        legacy.id = "s" + Date.now().toString(36) + "legacy";
        legacy.name = nextSampleName(sampleLib.list);
        legacy.createdAt = legacy.createdAt || Date.now();
        sampleLib.list.push(legacy);
        migrated = idbPutSample(legacy).then(function () { return idbRemoveSample(SAMPLE_KEY); }).then(function () { return true; }, function () { return true; });
      }
      return migrated.then(function (didMigrate) {
        sampleLib.loaded = true;
        if (sampleLib.draft) { syncSampleUI(); return; }
        var wantId = sampleLib.pendingId;
        if (audio.voice === SAMPLE_VOICE_ID || wantId || (didMigrate && audio.voice === SAMPLE_VOICE_ID)) {
          var pick = wantId ? findSavedSample(wantId) : null;
          if (!pick && didMigrate && !wantId) pick = legacy;
          if (!pick && !wantId && sampleLib.list.length === 1 && audio.voice === SAMPLE_VOICE_ID) pick = sampleLib.list[0];
          if (pick) selectSavedSample(pick.id);
          else { setActivePcm(null); setVoice(lastSynthVoice); }
        }
        if (audio.voice !== SAMPLE_VOICE_ID) setSampleStatus(sampleLib.list.length ? "" : "No saved samples yet");
        syncSampleUI();
      });
    });
  }

  function stopStreamTracks(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function (tr) { try { tr.stop(); } catch (e) {} }); } catch (e) {}
  }

  function pickRecorderMime() {
    if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
    var list = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
    for (var i = 0; i < list.length; i++) {
      try { if (MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (e) {}
    }
    return "";
  }

  function decodeBlobForSample(blob) {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return Promise.reject(new Error("Web Audio unavailable"));
    var ctx = audio.ctx;
    var temp = null;
    if (!ctx || ctx.state === "closed") {
      temp = new AC();
      ctx = temp;
    }
    return blob.arrayBuffer().then(function (ab) {
      return ctx.decodeAudioData(ab.slice(0));
    }).then(function (buf) {
      if (temp) try { temp.close(); } catch (e) {}
      return buf;
    }, function (err) {
      if (temp) try { temp.close(); } catch (e) {}
      throw err;
    });
  }

  function nativeSampleRecorder() {
    return !!(window.AplusNative && typeof window.AplusNative.sampleRecStart === "function");
  }

  function beginSampleHold(pointerId, fromKey) {
    if (sampleRec.holding || sampleRec.recording || sampleRec.requesting) return;
    closeNameRow();
    if (window.AplusNative && typeof window.AplusNative.micPermission === "function") {
      var mic = "";
      try { mic = String(window.AplusNative.micPermission() || ""); } catch (e) { mic = ""; }
      if (mic && mic !== "granted") {
        setSampleStatus("Allow microphone access, then hold Record to sample.");
        syncSampleUI();
        try { window.AplusNative.requestMicPermission(); } catch (e) {}
        return;
      }
    }
    if (nativeSampleRecorder()) {
      sampleRec.holding = true;
      sampleRec.pointerId = pointerId;
      sampleRec.keyDown = !!fromKey;
      sampleRec.native = true;
      sampleRec.recording = true;
      setSampleStatus("Recording…");
      syncSampleUI();
      var started = false;
      try { started = window.AplusNative.sampleRecStart() !== false; } catch (e) { started = false; }
      if (!started && sampleRec.native) {
        sampleRec.native = false;
        sampleRec.recording = false;
        sampleRec.holding = false;
        sampleRec.pointerId = null;
        sampleRec.keyDown = false;
        if (sampleState.status === "Recording…") setSampleStatus("Could not start recording.");
        syncSampleUI();
      }
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function" || typeof MediaRecorder === "undefined") {
      setSampleStatus("Microphone not available on this device.");
      syncSampleUI();
      return;
    }
    sampleRec.holding = true;
    sampleRec.pointerId = pointerId;
    sampleRec.keyDown = !!fromKey;
    sampleRec.requesting = true;
    setSampleStatus("Starting mic…");
    syncSampleUI();
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      sampleRec.requesting = false;
      // First-time permission dialog interrupts the press; release cleanly so the next hold records immediately.
      if (!sampleRec.holding) {
        stopStreamTracks(stream);
        setSampleStatus("Mic ready — hold Record to sample");
        syncSampleUI();
        return;
      }
      var mime = pickRecorderMime();
      var recorder;
      try {
        recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      } catch (e) {
        stopStreamTracks(stream);
        sampleRec.holding = false;
        sampleRec.pointerId = null;
        sampleRec.keyDown = false;
        setSampleStatus("Could not start recording.");
        syncSampleUI();
        return;
      }
      var chunks = [];
      sampleRec.stream = stream;
      sampleRec.recorder = recorder;
      sampleRec.chunks = chunks;
      sampleRec.recording = true;
      sampleRec.startedAt = performance.now();
      recorder.ondataavailable = function (ev) {
        if (ev && ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = function () {
        stopStreamTracks(stream);
        if (sampleRec.timer) { clearTimeout(sampleRec.timer); sampleRec.timer = 0; }
        sampleRec.recording = false;
        sampleRec.holding = false;
        sampleRec.pointerId = null;
        sampleRec.keyDown = false;
        sampleRec.stream = null;
        sampleRec.recorder = null;
        setSampleStatus("Recording failed — try again.");
        syncSampleUI();
      };
      recorder.onstop = function () {
        var elapsed = performance.now() - sampleRec.startedAt;
        stopStreamTracks(stream);
        if (sampleRec.timer) { clearTimeout(sampleRec.timer); sampleRec.timer = 0; }
        sampleRec.recording = false;
        sampleRec.stream = null;
        sampleRec.recorder = null;
        syncSampleUI();
        var blob = new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" });
        if (!blob.size || elapsed < 40) {
          setSampleStatus(sampleState.pcm ? ("Recorded (" + formatSampleDuration(sampleState.pcm.duration) + ") — hold longer to replace") : "Hold longer to record a sample.");
          syncSampleUI();
          return;
        }
        setSampleStatus("Processing sample…");
        syncSampleUI();
        decodeBlobForSample(blob).then(function (buf) {
          var trimmed = trimAudioBuffer(buf);
          if (!trimmed) {
            setSampleStatus(sampleState.pcm ? ("Recorded (" + formatSampleDuration(sampleState.pcm.duration) + ") — no sound detected") : "No sound detected — try again.");
            syncSampleUI();
            return;
          }
          applySamplePcm(trimmed);
        }).catch(function () {
          setSampleStatus(sampleState.pcm ? ("Recorded (" + formatSampleDuration(sampleState.pcm.duration) + ") — could not decode") : "Could not process recording — try again.");
          syncSampleUI();
        });
      };
      setSampleStatus("Recording…");
      syncSampleUI();
      recorder.start();
      sampleRec.timer = setTimeout(function () {
        if (sampleRec.recording) endSampleHold(true);
      }, SAMPLE_MAX_MS);
    }, function (err) {
      sampleRec.requesting = false;
      sampleRec.holding = false;
      sampleRec.pointerId = null;
      sampleRec.keyDown = false;
      var name = err && err.name ? err.name : "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setSampleStatus("Microphone permission denied.");
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setSampleStatus("No microphone found.");
      } else {
        setSampleStatus("Could not access microphone." + (name ? " (" + name + ")" : ""));
      }
      syncSampleUI();
    });
  }

  function endSampleHold(force) {
    if (!force && !sampleRec.holding && !sampleRec.recording) return;
    sampleRec.holding = false;
    sampleRec.pointerId = null;
    sampleRec.keyDown = false;
    if (sampleRec.timer) { clearTimeout(sampleRec.timer); sampleRec.timer = 0; }
    if (sampleRec.native) {
      sampleRec.native = false;
      sampleRec.recording = false;
      setSampleStatus("Saving sample…");
      syncSampleUI();
      try { window.AplusNative.sampleRecStop(); } catch (e) {}
      return;
    }
    if (sampleRec.recording && sampleRec.recorder) {
      sampleRec.recording = false;
      syncSampleUI();
      try {
        if (sampleRec.recorder.state !== "inactive") sampleRec.recorder.stop();
      } catch (e) {
        stopStreamTracks(sampleRec.stream);
        sampleRec.stream = null;
        sampleRec.recorder = null;
      }
    }
  }

  // Little-endian signed 16-bit PCM, Base64, to floats in [-1, 1].
  function decodePcm16Base64(b64) {
    var bin = atob(String(b64 || ""));
    var n = bin.length >> 1;
    var out = new Float32Array(n);
    for (var i = 0; i < n; i++) {
      var s = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
      if (s >= 0x8000) s -= 0x10000;
      out[i] = s / 32768;
    }
    return out;
  }

  function resetNativeSampleRec() {
    sampleRec.native = false;
    sampleRec.recording = false;
    sampleRec.holding = false;
    sampleRec.pointerId = null;
    sampleRec.keyDown = false;
  }

  window.aplusNativeSample = function (sampleRate, b64) {
    resetNativeSampleRec();
    var samples, bounds, len;
    try {
      samples = decodePcm16Base64(b64);
      bounds = trimSampleBounds(samples, sampleRate);
    } catch (e) {
      setSampleStatus("Could not process recording — try again.");
      syncSampleUI();
      return;
    }
    len = bounds.end - bounds.start;
    if (!(sampleRate > 0) || len <= 0) {
      setSampleStatus(sampleState.pcm ? ("Recorded (" + formatSampleDuration(sampleState.pcm.duration) + ") — no sound detected") : "No sound detected — try again.");
      syncSampleUI();
      return;
    }
    applySamplePcm({ channels: [samples.slice(bounds.start, bounds.end)], sampleRate: sampleRate, duration: len / sampleRate });
  };

  window.aplusNativeSampleError = function (msg) {
    resetNativeSampleRec();
    setSampleStatus(String(msg || "Recording failed — try again."));
    syncSampleUI();
  };

  window.aplusMicPermission = function (ok) {
    setSampleStatus(ok ? "Mic ready — hold Record to sample" : "Microphone permission denied.");
    syncSampleUI();
  };

  function bindSampleControls() {
    if (sampleEls.record) {
      sampleEls.record.addEventListener("contextmenu", function (e) { e.preventDefault(); });
      sampleEls.record.addEventListener("pointerdown", function (e) {
        if (e.button !== 0) return;
        e.preventDefault();
        try { sampleEls.record.setPointerCapture(e.pointerId); } catch (err) {}
        beginSampleHold(e.pointerId, false);
      });
      var onPointerEnd = function (e) {
        if (sampleRec.pointerId != null && e.pointerId !== sampleRec.pointerId) return;
        endSampleHold(false);
      };
      sampleEls.record.addEventListener("pointerup", onPointerEnd);
      sampleEls.record.addEventListener("pointercancel", onPointerEnd);
      sampleEls.record.addEventListener("keydown", function (e) {
        if (e.key !== " " && e.key !== "Enter") return;
        if (e.repeat) { e.preventDefault(); return; }
        e.preventDefault();
        beginSampleHold(null, true);
      });
      sampleEls.record.addEventListener("keyup", function (e) {
        if (e.key !== " " && e.key !== "Enter") return;
        if (!sampleRec.keyDown) return;
        e.preventDefault();
        endSampleHold(false);
      });
    }
    if (sampleEls.clear) {
      sampleEls.clear.addEventListener("click", function () { clearDraft(); });
    }
    if (sampleEls.save) {
      sampleEls.save.addEventListener("click", function () { openNameRow(true); });
    }
    if (sampleEls.rename) {
      sampleEls.rename.addEventListener("click", function () { openRenameRow(); });
    }
    if (sampleEls.del) {
      sampleEls.del.addEventListener("click", function () { deleteActiveSample(); });
    }
    if (sampleEls.nameRow) {
      sampleEls.nameRow.addEventListener("submit", function (e) {
        e.preventDefault();
        var value = sampleEls.name ? sampleEls.name.value : "";
        if (sampleNameMode === "rename") renameActiveSample(value);
        else saveDraft(value);
      });
    }
    if (sampleEls.nameCancel) {
      sampleEls.nameCancel.addEventListener("click", function () { closeNameRow(); syncSampleUI(); });
    }
    if (sampleEls.name) {
      sampleEls.name.addEventListener("keydown", function (e) {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        closeNameRow();
        syncSampleUI();
      });
    }
    window.addEventListener("blur", function () {
      if (sampleRec.holding || sampleRec.recording) endSampleHold(true);
    });
    window.addEventListener("blur", fountainStopHeld);
    syncSampleUI();
    loadSampleLibrary();
  }

  function startVoice(note, vel) {
    if (!audio.enabled) return;
    if (!soundDataReady) {
      if (!soundLoadError && soundDataWait && soundDataWait.then) {
        soundDataWait.then(function () {
          if (soundDataReady && (state.held[note] || state.sustained[note])) startVoice(note, vel);
        });
      }
      return;
    }
    var ctx = ensureAudio();
    if (!ctx || ctx.state === "closed") return;
    // A stored "on" preference still needs a user gesture to resume.
    if (ctx.state !== "running") return;
    if (!audio.chain) return;
    stopVoice(note, true);
    if (audio.voice === SAMPLE_VOICE_ID && startSampleVoice(ctx, audio.chain.input, note, vel, ctx.currentTime, true)) {
      return;
    }
    startVoiceOn(ctx, audio.chain.input, note, vel, ctx.currentTime, soundProfile(), true);
  }

  // A+Piano Android app 1.6+ can play Soft Piano and the Rock beat natively, so they keep sounding
  // with the screen off. Only keyboard and on-screen notes use it; everything else stays on Web Audio.
  // Browsers have no AplusNative.nativeSound, so nothing here runs for them.
  var nativeCaps = (function () {
    try {
      if (!window.AplusNative || typeof window.AplusNative.nativeSound !== "function") return null;
      var c = JSON.parse(window.AplusNative.nativeSound());
      return c && c.version === 1 && c.ok !== false && Array.isArray(c.voices) && Array.isArray(c.beats) ? c : null;
    } catch (e) { return null; }
  })();
  var nativeTaps = {}, nativeProfileSet = false;
  function nativePiano() {
    return !!(nativeCaps && audio.enabled && soundDataReady && nativeCaps.voices.indexOf(audio.voice) >= 0);
  }
  function nativeBeat(id) { return !!(nativeCaps && soundDataReady && nativeCaps.beats.indexOf(id) >= 0); }
  function nativeCall(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    try { return window.AplusNative[name].apply(window.AplusNative, args); } catch (e) { return null; }
  }
  function releaseNativeTaps() {
    Object.keys(nativeTaps).forEach(function (n) { nativeCall("noteOff", parseInt(n, 10)); });
    nativeTaps = {};
  }
  // The app plays MIDI natively only while the page says: sound on and a native voice selected.
  function syncNativeSound() {
    if (!nativeCaps || !soundDataReady) return;
    nativeCall("soundConfig", JSON.stringify({ enabled: audio.enabled, volume: audio.volume,
      // Before Web Audio starts (native notes don't need it) the profile is still the boot default.
      profile: nativeProfileSet ? audio.profile : detectSoundProfileId(), voice: audio.voice }));
    if (!nativePiano()) releaseNativeTaps();
  }

  function soundNoteOn(note, vel, source) {
    if ((source === "midi" || source === "touch" || source === "glide") && nativePiano()) {
      stopVoice(note, true);
      // Keyboard notes were already played by the app before they reached the page.
      if (source === "touch" || source === "glide") { nativeTaps[note] = true; nativeCall("noteOn", note, vel); }
      return;
    }
    startVoice(note, vel);
  }

  function soundNoteOff(note) {
    if (nativeTaps[note]) { delete nativeTaps[note]; nativeCall("noteOff", note); }
    stopVoice(note, false);
  }

  function startHeldVoices() {
    if (!audio.enabled || nativePiano()) return;
    Object.keys(state.held).forEach(function (n) {
      var e = state.held[n];
      startVoice(parseInt(n, 10), e && e.vel != null ? e.vel : 100);
    });
    Object.keys(state.sustained).forEach(function (n) {
      if (!state.held[n]) startVoice(parseInt(n, 10), 80);
    });
  }

  function voiceRadios() {
    return document.querySelectorAll('#play-voice input[name="play-voice"]');
  }

  function syncVoiceUI() {
    Array.prototype.forEach.call(voiceRadios(), function (r) {
      var on = r.value === audio.voice;
      r.checked = on;
      r.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  var lastSynthVoice = DEFAULT_VOICE;

  function hasSample() {
    return !!(sampleState.pcm && sampleState.pcm.duration > 0);
  }

  // Sample with nothing recorded would be silent, so fall back to the last synth voice.
  function dropEmptySampleVoice() {
    if (audio.voice === SAMPLE_VOICE_ID && !hasSample()) setVoice(lastSynthVoice);
  }

  function setVoice(id) {
    audio.voice = isValidVoice(id) ? id : DEFAULT_VOICE;
    if (audio.voice !== SAMPLE_VOICE_ID) lastSynthVoice = audio.voice;
    syncVoiceUI();
    saveSoundPref();
    syncNativeSound();
    if (audio.enabled && audio.ctx && audio.ctx.state === "running") startHeldVoices();
    return audio.voice;
  }

  function syncSoundUI() {
    if (els.btnSound) {
      els.btnSound.setAttribute("aria-pressed", audio.enabled ? "true" : "false");
      els.btnSound.setAttribute("aria-label", audio.enabled ? "Sound on." : "Sound off.");
    }
    if (els.soundVolume) {
      var pct = Math.round(audio.volume * 100);
      els.soundVolume.value = String(pct);
      els.soundVolume.setAttribute("aria-valuetext", pct + " percent.");
      var out = document.getElementById("sound-volume-out");
      if (out) out.textContent = pct + "%";
    }
    if (els.soundControls) {
      els.soundControls.hidden = !audio.supported;
    }
    syncVoiceUI();
  }

  function setSoundEnabled(on) {
    audio.enabled = !!on;
    if (audio.enabled) {
      if (!soundDataReady) {
        if (!soundLoadError && soundDataWait && soundDataWait.then) {
          soundDataWait.then(function () { if (audio.enabled) { ensureAudio(); startHeldVoices(); } });
        }
      } else {
        ensureAudio();
        startHeldVoices();
      }
    } else {
      silenceAll(true);
    }
    syncNativeSound();
    syncSoundUI();
    saveSoundPref();
  }

  function setSoundVolume(vol) {
    audio.volume = Math.max(0, Math.min(1, vol));
    if (audio.master && audio.ctx) {
      try { audio.master.gain.setTargetAtTime(audio.volume, audio.ctx.currentTime, 0.02); }
      catch (e) { audio.master.gain.value = audio.volume; }
    }
    syncNativeSound();
    syncSoundUI();
    saveSoundPref();
  }

  function maybeResumeAudio() {
    if (!audio.enabled) return;
    ensureAudio();
  }

  function analyzeSoundProfile(profileId) {
    var id = SOUND_PROFILES[profileId] ? profileId : detectSoundProfileId();
    var profile = soundProfile(id);
    var Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Offline) return Promise.reject(new Error("OfflineAudioContext is not available."));
    var sr = 44100, dur = 1, notes = [48, 60, 72], names = ["C3", "C4", "C5"];
    function stats(buffer, t0, t1) {
      var data = buffer.getChannelData(0);
      var start = Math.max(0, Math.floor(t0 * sr));
      var end = Math.min(data.length, Math.floor(t1 * sr));
      var sum = 0, peak = 0, i;
      for (i = start; i < end; i++) {
        var a = data[i] < 0 ? -data[i] : data[i];
        if (a > peak) peak = a;
        sum += data[i] * data[i];
      }
      var n = end - start;
      return { rms: n > 0 ? Math.sqrt(sum / n) : 0, peak: peak, clipped: peak >= 0.999 };
    }
    function render(noteList, velocity) {
      var ctx = new Offline(1, Math.ceil(sr * dur), sr);
      var chain = buildMasterChain(ctx, profile, ctx.destination, 1);
      var i;
      for (i = 0; i < noteList.length; i++) {
        startVoiceOn(ctx, chain.input, noteList[i], velocity, 0, profile, false, DEFAULT_VOICE);
      }
      return ctx.startRendering().then(function (buffer) {
        var mid = stats(buffer, 0.08, 0.88);
        var all = stats(buffer, 0, dur);
        return { rms: mid.rms, peak: all.peak, clipped: all.clipped };
      });
    }
    return Promise.all(notes.map(function (n) { return render([n], 100); })).then(function (parts) {
      return render([48, 52, 55, 60, 64, 67], 127).then(function (chord) {
        var levels = {}, min = Infinity, max = 0, i;
        for (i = 0; i < notes.length; i++) {
          levels[names[i]] = { midi: notes[i], rms: parts[i].rms, peak: parts[i].peak, clipped: parts[i].clipped };
          if (parts[i].rms > 0 && parts[i].rms < min) min = parts[i].rms;
          if (parts[i].rms > max) max = parts[i].rms;
        }
        var spread = (min > 0 && max > 0) ? 20 * Math.log10(max / min) : Infinity;
        return { profile: id, label: profile.label, notes: levels, spreadDb: spread, even: spread <= 3.1, chord: chord };
      });
    });
  }

  function onSoundToggle(e) {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    setSoundEnabled(!audio.enabled);
  }

  loadSoundPref();
  audio.profile = detectSoundProfileId();
  syncSoundUI();
  Array.prototype.forEach.call(voiceRadios(), function (r) {
    r.addEventListener("change", function () {
      if (!r.checked) return;
      sampleLib.activeId = null;
      sampleLib.draftActive = false;
      closeNameRow();
      setVoice(r.value);
      syncSampleUI();
    });
  });
  bindSampleControls();
  window.addEventListener("resize", refreshSoundProfile);
  if (els.btnSound) {
    els.btnSound.addEventListener("click", onSoundToggle);
    els.btnSound.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
  }
  if (els.soundVolume) {
    els.soundVolume.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    els.soundVolume.addEventListener("click", function (e) { e.stopPropagation(); });
    els.soundVolume.addEventListener("input", function (e) {
      e.stopPropagation();
      var v = (parseInt(els.soundVolume.value, 10) || 0) / 100;
      setSoundVolume(v);
      if (v > 0 && !audio.enabled) setSoundEnabled(true);
    });
  }
  if (els.soundControls) {
    els.soundControls.addEventListener("click", function (e) { e.stopPropagation(); });
    els.soundControls.addEventListener("pointerdown", function (e) { e.stopPropagation(); });
    els.soundControls.addEventListener("keydown", function (e) { e.stopPropagation(); });
  }
  document.addEventListener("pointerdown", maybeResumeAudio, true);
  document.addEventListener("keydown", maybeResumeAudio, true);

  /* ---------- UI events ---------- */

  els.status.addEventListener("click", function (e) {
    var t = e.target;
    if (t && t.closest && t.closest(".reload-link")) {
      e.preventDefault();
      location.reload();
      return;
    }
    if (t && t.closest && t.closest(".scan-link")) {
      e.preventDefault();
      scanAgain();
      return;
    }
    if (isConnectAction() || statusRetry) connectAction();
  });
  els.status.addEventListener("keydown", function (e) {
    if (!isConnectAction()) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      connectAction();
    }
  });
  els.btnResetRange.addEventListener("click", resetRange);
  els.filterRt.addEventListener("change", function () {
    state.filterRealtime = els.filterRt.checked;
  });
  els.btnClear.addEventListener("click", function () {
    state.log = [];
    renderLog();
  });
  if (els.paneSwitch) {
    els.paneSwitch.addEventListener("click", function (e) {
      var tab = e.target && e.target.closest && e.target.closest("[role='tab']");
      if (!tab || !els.paneSwitch.contains(tab)) return;
      var id = tab.id && tab.id.indexOf("tab-") === 0 ? tab.id.slice(4) : "";
      if (id) showPane(id);
    });
    els.paneSwitch.addEventListener("keydown", onPaneSwitchKey);
  }
  if (els.btnDebugScan) {
    els.btnDebugScan.addEventListener("click", function () {
      scanAgain();
      if (debugState.open) renderDebug();
    });
  }
  if (els.btnDebugCopy) els.btnDebugCopy.addEventListener("click", copyDebugReport);
  window.addEventListener("hashchange", function () {
    if (isDebugHash()) showPane("help", { remember: false });
    else if (state.pane === "help") showPane(loadPanePref() === "help" ? "stats" : loadPanePref(), { remember: false });
  });

  var building = false;
  var playLayoutLock = 0;
  var playLiveProp = null;
  var play3dFitMode = "full";
  var playAdjusting = false;
  var kbSig = "";
  function keyboardSignature() {
    var r = displayedRange();
    var mode = (play && typeof playKeysMode === "function") ? playKeysMode() : "";
    var w = els.kbScroll ? els.kbScroll.clientWidth : 0;
    var pref = (play && typeof playKeysPref === "function") ? playKeysPref() : { left: 0, right: 0 };
    return [r.low, r.high, mode, pref.left, pref.right, Math.round(w), Math.round(window.innerHeight || 0)].join("|");
  }
  function rebuildKeyboard() {
    if (building || playLayoutLock || playAdjusting) return;
    var sig = keyboardSignature();
    if (sig === kbSig && els.keyboard && els.keyboard.querySelector(".key")) return;
    building = true;
    try { buildKeyboard(); kbSig = sig; } finally { building = false; }
  }
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(function () {
      if (building || playLayoutLock || playAdjusting) return;
      rebuildKeyboard();
    }).observe(els.kbScroll);
  } else {
    window.addEventListener("resize", rebuildKeyboard);
  }
  window.addEventListener("resize", function () {
    // Follow orientation changes even if the scrollport size report is delayed.
    if (playLayoutLock || playAdjusting) return;
    requestAnimationFrame(rebuildKeyboard);
  });

  /* ---------- Play: falling notes onto the keys, next keys lit ---------- */

  var MODE_STORE_KEY = "aplus.mode.v1";
  var SHEET_TAB_STORE_KEY = "aplus.playsheet.tab.v2";
  var SHEET_TABS = ["music", "display", "sound", "arcade", "test"];
  var SHEET_MENU_IDS = ["songs", "beats", "music", "display", "sound", "arcade", "test"]; // "songs" / "beats" open the music panel in that mode
  var SHEET_TAB_LABELS = { music: "Songs", songs: "Songs", beats: "Jam", display: "Display", sound: "Sounds", arcade: "Arcade", test: "Connection" };
  var sheetTab = "menu";
  var LOOKAHEAD_BEATS = 5;   // default beats visible above the keys (Display → Highway)
  var PLAY_KEY_RATIO = 4.5;  // white key visible length / width (real: ~150 / 23.5 mm, front part shown)
  var PLAY_BLACK_LEN = 0.62; // black key length / white key length
  var PLAY_KEY_CAP_PORT = 0.33; // key height cap, share of viewport height
  var PLAY_KEY_CAP_LAND = 0.40;
  var FAR_SCALE = 1;         // highway far end width / near end width (1 = straight lanes)
  var PLAY_TILT_MAX_DEG = 60; // most the Play keys tilt away to fit more on screen
  var PLAY_TILT_MIN_DEG = 12; // least: a modest bench-view tilt even when flat keys would fit
  var PLAY_KEY_MAX = 0.6;    // Key height handle: highest key top, share of screen height
  var PLAY_KEY_MIN = 0.1;    // lowest, share of screen height (at least PLAY_KEY_MIN_PX)
  var PLAY_KEY_MIN_PX = 48;
  var KEY_HEIGHT_STORE_KEY = "aplus.keyheight.v1";
  var KEY_FACE_STORE_KEY = "aplus.keyface.v1";
  var KEY_PROP_STORE_KEY = "aplus.keyprop.v1";
  // Real piano millimeters (full-size). The 3D keyboard uses these; sliders adjust
  // black length / white length and white width / white length around these defaults.
  var PLAY3D_WHITE_LEN_MM = 150, PLAY3D_WHITE_PITCH_MM = 23.5, PLAY3D_BLACK_LEN_MM = 95, PLAY3D_BLACK_WID_MM = 13.7;
  var PLAY3D_WHITE_H_MM = 18, PLAY3D_BLACK_RISE_MM = 12;
  var PLAY3D_BLACK_LEN_DEF = PLAY3D_BLACK_LEN_MM / PLAY3D_WHITE_LEN_MM;
  var PLAY3D_WIDTH_DEF = PLAY3D_WHITE_PITCH_MM / PLAY3D_WHITE_LEN_MM;
  var PLAY3D_BLACK_LEN_MIN = 0.45, PLAY3D_BLACK_LEN_MAX = 0.80;
  var PLAY3D_WIDTH_MIN = 0.10, PLAY3D_WIDTH_MAX = 0.20;
  function clampBlackLen(v) {
    if (v == null || v === "") return PLAY3D_BLACK_LEN_DEF;
    v = +v;
    if (!isFinite(v)) return PLAY3D_BLACK_LEN_DEF;
    return Math.max(PLAY3D_BLACK_LEN_MIN, Math.min(PLAY3D_BLACK_LEN_MAX, v));
  }
  function clampKeyWidth(v) {
    if (v == null || v === "") return PLAY3D_WIDTH_DEF;
    v = +v;
    if (!isFinite(v)) return PLAY3D_WIDTH_DEF;
    return Math.max(PLAY3D_WIDTH_MIN, Math.min(PLAY3D_WIDTH_MAX, v));
  }
  function playWhiteHCap(land) {
    return land ? PLAY_KEY_CAP_LAND : PLAY_KEY_CAP_PORT;
  }
  function playWhiteHMin(land, viewH) {
    viewH = viewH || (playKeyH && playKeyH.view) || window.innerHeight || 0;
    if (!(viewH > 0)) return PLAY_KEY_MIN;
    return Math.max(PLAY_KEY_MIN, PLAY_KEY_MIN_PX / viewH);
  }
  function clampWhiteH(v, land, viewH) {
    var cap = playWhiteHCap(land), min = playWhiteHMin(land, viewH);
    if (v == null || v === "") return cap;
    v = +v;
    if (!isFinite(v)) return cap;
    return Math.max(min, Math.min(cap, v));
  }
  function loadKeyProp(land) {
    try {
      var o = JSON.parse(localStorage.getItem(KEY_PROP_STORE_KEY) || "{}")[land ? "land" : "port"] || {};
      // Old "width" values are kept for parked 3D code but ignored for 2D height.
      return { blackLen: clampBlackLen(o.blackLen), width: clampKeyWidth(o.width), whiteH: clampWhiteH(o.whiteH, land) };
    } catch (e) { return { blackLen: PLAY3D_BLACK_LEN_DEF, width: PLAY3D_WIDTH_DEF, whiteH: playWhiteHCap(land) }; }
  }
  function saveKeyProp(blackLen, width, whiteH) {
    try {
      var all = JSON.parse(localStorage.getItem(KEY_PROP_STORE_KEY) || "{}");
      var land = !!(playKeyH && playKeyH.land);
      var prev = all[land ? "land" : "port"] || {};
      all[land ? "land" : "port"] = {
        blackLen: clampBlackLen(blackLen),
        width: clampKeyWidth(width != null && width !== "" ? width : prev.width),
        whiteH: clampWhiteH(whiteH, land)
      };
      localStorage.setItem(KEY_PROP_STORE_KEY, JSON.stringify(all));
    } catch (e) {}
  }
  function play3dBlackLenRatio() {
    if (playLiveProp && playLiveProp.blackLen != null) return clampBlackLen(playLiveProp.blackLen);
    return loadKeyProp(playKeyH && playKeyH.land).blackLen;
  }
  function play3dWidthRatio() {
    if (playLiveProp && playLiveProp.width != null) return clampKeyWidth(playLiveProp.width);
    return loadKeyProp(playKeyH && playKeyH.land).width;
  }
  function playWhiteHShare() {
    var land = !!(playKeyH && playKeyH.land);
    if (playLiveProp && playLiveProp.whiteH != null) return clampWhiteH(playLiveProp.whiteH, land);
    return loadKeyProp(land).whiteH;
  }
  function keyPropText(kind, v, land) {
    if (kind === "blackLen") return Math.round(clampBlackLen(v) * 100) + "%";
    if (kind === "whiteH") {
      var pct = Math.round(clampWhiteH(v, land) * 1000) / 10;
      return (pct % 1 === 0 ? String(Math.round(pct)) : String(pct)) + "%";
    }
    return Math.round(clampKeyWidth(v) * 1000) / 10 + "%";
  }
  var PLAY_FACE_WHITE = 4, PLAY_FACE_BLACK = 4, PLAY_FACE_MIN = 2, PLAY_FACE_PAD = 3;
  function facePad(f) { return Math.max(7, Math.round(f) + PLAY_FACE_PAD); }
  // Black front faces stay short: never taller than the white face, and never
  // long enough to run from the black-key end down to the white front edge.
  function faceBlack(f, keyH) {
    f = +f;
    if (!(f > 0)) return PLAY_FACE_MIN;
    var h = keyH == null ? (playKeyH && playKeyH.now) : keyH;
    var gap = Math.max(0, (1 - PLAY_BLACK_LEN) * Math.max(0, +h || 0));
    var cap = gap > 0 ? Math.max(PLAY_FACE_MIN, gap * 0.4) : f;
    return +Math.min(f, cap).toFixed(1);
  }
  var LEAD_IN_BEATS = 5;     // default beats before the first note reaches the keys (Display → Lead-in)
  var HIGHWAY_STORE_KEY = "aplus.highway.v1";
  // Slider values are in the chosen unit (beats or measures). Drawing and timing use effective beats.
  var DEFAULT_HIGHWAY_UNIT = "measures";
  var DEFAULT_HIGHWAY_MEASURES = 1;
  var DEFAULT_LEAD_IN_MEASURES = 1;
  var highwayUnit = DEFAULT_HIGHWAY_UNIT;
  var highwayBeats = DEFAULT_HIGHWAY_MEASURES;
  var leadInBeats = DEFAULT_LEAD_IN_MEASURES;
  function songBeatsPerBar() {
    return (play && play.midi && play.midi.beatsPerBar > 0) ? play.midi.beatsPerBar : 4;
  }
  function unitRange(which) {
    if (highwayUnit === "measures") return which === "lead" ? [1, 4] : [1, 4];
    return which === "lead" ? [1, 16] : [2, 16];
  }
  function clampUnit(v, which, def) {
    if (v == null || v === "") return def;
    v = Math.round(+v);
    if (!isFinite(v)) return def;
    var r = unitRange(which);
    return Math.max(r[0], Math.min(r[1], v));
  }
  function effectiveHighwayBeats() { return highwayUnit === "measures" ? highwayBeats * songBeatsPerBar() : highwayBeats; }
  function effectiveLeadInBeats() { return highwayUnit === "measures" ? leadInBeats * songBeatsPerBar() : leadInBeats; }
  function unitText(n) {
    var word = highwayUnit === "measures" ? "measure" : "beat";
    return n + " " + word + (n === 1 ? "" : "s");
  }
  try {
    var hwSaved = JSON.parse(localStorage.getItem(HIGHWAY_STORE_KEY) || "null");
    if (hwSaved && typeof hwSaved === "object") {
      highwayUnit = hwSaved.unit === "measures" ? "measures" : "beats";
      var savedHorizon = hwSaved.horizon != null ? hwSaved.horizon : hwSaved.highway;
      var beatsUnit = highwayUnit === "beats";
      highwayBeats = clampUnit(savedHorizon, "horizon", beatsUnit ? LOOKAHEAD_BEATS : DEFAULT_HIGHWAY_MEASURES);
      leadInBeats = clampUnit(hwSaved.leadIn, "lead", beatsUnit ? LEAD_IN_BEATS : DEFAULT_LEAD_IN_MEASURES);
    }
  } catch (e) {}
  function saveHighwayPref() {
    try { localStorage.setItem(HIGHWAY_STORE_KEY, JSON.stringify({ unit: highwayUnit, horizon: highwayBeats, leadIn: leadInBeats })); } catch (e) {}
  }
  var EARLY_BEATS = 0.25;    // a key pressed this close before its note still counts
  var RUNG_FILES = [["rh", "rh_midi"], ["roots", "roots_midi"], ["full", "full_midi"]];
  var play = {
    index: null, song: null, rung: null, midi: null, steps: [], step: 0, hit: {},
    beat: 0, endBeat: 0, playing: false, wait: true, rate: 1, last: 0, raf: 0, drawn: 0, sounding: {}, lit: "",
    rangeLow: null, rangeHigh: null
  };
  var pe = {
    modeKeyboard: document.getElementById("mode-keyboard"),
    modePlay: document.getElementById("mode-play"),
    song: document.getElementById("play-song"),
    rung: document.getElementById("play-rung"),
    toggle: document.getElementById("play-toggle"),
    restart: document.getElementById("play-restart"),
    wait: document.getElementById("play-wait"),
    tempo: document.getElementById("play-tempo"),
    keys: document.getElementById("play-keys"),
    tempoOut: document.getElementById("play-tempo-out"),
    canvas: document.getElementById("highway"),
    sheet: document.getElementById("play-sheet"),
    pause: document.getElementById("play-pause"),
    keyHeight: document.getElementById("key-height"),
    keyFace: document.getElementById("key-face"),
    midiMsg: document.getElementById("play-midi-msg"),
    midiConnect: document.getElementById("play-midi-connect"),
    toTest: document.getElementById("play-to-test"),
    beat: document.getElementById("play-beat"),
    challenge: document.getElementById("play-challenge"),
    tempoRow: document.querySelector(".play-tempo-row")
  };

  /* ---------- Beats: built-in drum loops (Web Audio synth, no samples) ---------- */

  var BEAT_STORE_KEY = "aplus.beats.v1";
  // Defaults below are overwritten from data/sound.json; they only keep the tempo
  // slider in range if the file has not been applied yet.
  var BEAT_BPM_MIN = 40, BEAT_BPM_MAX = 200;
  var BEAT_TICK_MS = 25, BEAT_AHEAD = 0.1;
  var BEAT_BUS_GAIN = 0.16;
  var BEAT_VOICES = ["kick", "snare", "hat", "rim"];
  var BEAT_LEVEL = { X: 1, x: 0.72, o: 0.38 };
  var BEATS = [];
  var DRUM_HITS = {};
  var DRUM_ENV = { attack: 0.002, floor: 0.0001, stopPad: 0.03 };
  var DRUM_NOISE_SEED = 12345;
  var beats = { mode: "songs", id: "rock", bpm: {}, playing: false, timer: 0, st: null, bus: null, native: false };
  var beatNoise = null;

  function beatById(id) {
    for (var i = 0; i < BEATS.length; i++) if (BEATS[i].id === id) return BEATS[i];
    return BEATS[0];
  }
  function beatClampBpm(v, fallback) {
    v = Math.round(+v);
    if (!isFinite(v)) v = fallback == null ? 100 : fallback;
    return Math.max(BEAT_BPM_MIN, Math.min(BEAT_BPM_MAX, v));
  }
  function beatStepsPerBar(b) { return b.bar * b.sub; }
  // Seconds from one step to the next at a given tempo (a step is 1/sub of a beat).
  function beatStepSeconds(b, bpm) { return 60 / (beatClampBpm(bpm, b.bpm) * b.sub); }
  // Drum hits that fall on a step: [{ voice, level, accent }].
  function beatHits(b, step) {
    var n = beatStepsPerBar(b), out = [];
    BEAT_VOICES.forEach(function (voice) {
      var ch = (b.pat[voice] || "").charAt(((step % n) + n) % n);
      if (BEAT_LEVEL[ch]) out.push({ voice: voice, level: BEAT_LEVEL[ch], accent: ch === "X" });
    });
    return out;
  }
  // Queue every step that starts before `until`. The step after each one is spaced with the tempo
  // read at that moment, so a tempo change takes hold at the next step with no jump in the timeline.
  function beatAdvance(st, until, b, bpm, emit) {
    var n = beatStepsPerBar(b), guard = 0;
    while (st.time < until && guard++ < 64) {
      emit(st.step, st.time);
      st.time += beatStepSeconds(b, bpm);
      st.step = (st.step + 1) % n;
    }
  }
  function beatBpmFor(id) {
    var b = beatById(id), v = beats.bpm[b.id];
    return beatClampBpm(v == null ? b.bpm : v, b.bpm);
  }

  function beatNoiseBuf(ctx) {
    if (beatNoise && beatNoise.ctx === ctx) return beatNoise.buf;
    var buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = buf.getChannelData(0), seed, i;
    seed = DRUM_NOISE_SEED || 12345;
    for (i = 0; i < d.length; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; d[i] = seed / 2147483648 - 1; }
    beatNoise = { ctx: ctx, buf: buf };
    return buf;
  }
  function beatEnv(g, t, peak, decay) {
    var floor = (DRUM_ENV && DRUM_ENV.floor) || 0.0001;
    var attack = (DRUM_ENV && DRUM_ENV.attack) || 0.002;
    g.gain.setValueAtTime(floor, t);
    g.gain.linearRampToValueAtTime(Math.max(floor * 2, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(floor, t + decay);
  }
  function beatNoiseHit(ctx, dest, t, type, freq, q, peak, decay) {
    var src = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    src.buffer = beatNoiseBuf(ctx);
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    beatEnv(g, t, peak, decay);
    src.connect(f); f.connect(g); g.connect(dest);
    src.start(t); src.stop(t + decay + ((DRUM_ENV && DRUM_ENV.stopPad) || 0.03));
  }
  function beatToneHit(ctx, dest, t, type, f0, f1, fSweep, peak, decay) {
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + fSweep);
    beatEnv(g, t, peak, decay);
    o.connect(g); g.connect(dest);
    o.start(t); o.stop(t + decay + ((DRUM_ENV && DRUM_ENV.stopPad) || 0.03));
  }
  // Resolve a drum-layer number: optional Accent suffix, then optional ByProfile override.
  function drumLayerNum(layer, key, accent, profileId) {
    var v = layer[key];
    if (accent && layer[key + "Accent"] != null) v = layer[key + "Accent"];
    if (profileId && layer[key + "ByProfile"] && layer[key + "ByProfile"][profileId] != null) {
      v = layer[key + "ByProfile"][profileId];
    }
    return v;
  }
  // One drum hit at audio time t. Layers come from data/sound.json (tone and filtered noise).
  function drumHit(ctx, dest, voice, level, accent, t, profileId) {
    var def = DRUM_HITS[voice];
    if (!def) return;
    (def.layers || []).forEach(function (layer) {
      var peak = (drumLayerNum(layer, "peak", accent, profileId) || 0) * level;
      var decay = drumLayerNum(layer, "decay", accent, profileId);
      if (layer.kind === "tone") {
        beatToneHit(ctx, dest, t, layer.type,
          drumLayerNum(layer, "f0", accent, profileId),
          drumLayerNum(layer, "f1", accent, profileId),
          drumLayerNum(layer, "fSweep", accent, profileId) || 0,
          peak, decay);
      } else if (layer.kind === "noise") {
        beatNoiseHit(ctx, dest, t, layer.filter,
          drumLayerNum(layer, "freq", accent, profileId),
          drumLayerNum(layer, "q", accent, profileId),
          peak, decay);
      }
    });
  }
  function beatPlayStep(ctx, dest, b, step, t, profileId) {
    beatHits(b, step).forEach(function (h) { drumHit(ctx, dest, h.voice, h.level, h.accent, t, profileId); });
  }

  function beatMakeBus(ctx) {
    var g = ctx.createGain();
    g.gain.value = BEAT_BUS_GAIN;
    g.connect(audio.chain.input);
    beats.bus = { ctx: ctx, gain: g };
  }
  function beatTick() {
    beats.timer = 0;
    if (!beats.playing) return;
    if (audio.enabled) {
      var ctx = audio.ctx;
      if (!ctx || ctx.state !== "running") ctx = ensureAudio();
      if (ctx && ctx.state === "running" && audio.chain) {
        var now = ctx.currentTime, b = beatById(beats.id);
        if (!beats.bus || beats.bus.ctx !== ctx) beatMakeBus(ctx);
        // First tick, sound just switched on, or the timer stalled: restart the timeline from now.
        if (!beats.st.ready || beats.st.time < now - 0.05) { beats.st.time = now + 0.05; beats.st.ready = true; }
        var bus = beats.bus.gain, profId = audio.profile;
        beatAdvance(beats.st, now + BEAT_AHEAD, b, beatBpmFor(b.id), function (step, t) {
          beatPlayStep(ctx, bus, b, step, t, profId);
        });
      }
    }
    beats.timer = setTimeout(beatTick, BEAT_TICK_MS);
  }
  function beatStart() {
    if (beats.playing) return;
    gameStop(false);
    ntnStop(false);
    simonStop(false);
    simonStop(false);
    if (!soundDataReady) {
      if (soundLoadError) return;
      if (soundDataWait && soundDataWait.then) {
        soundDataWait.then(function () { if (beatsActive() && !beats.playing) beatStart(); });
      }
      return;
    }
    beats.playing = true;
    beats.st = { step: 0, time: 0, ready: false };
    // Native beats are scheduled sample-accurately by the app and keep going with the screen off.
    beats.native = nativeBeat(beats.id) && nativeCall("beatStart", beats.id, beatBpmFor(beats.id)) === true;
    if (!beats.native) beatTick();
    updatePlayChrome();
  }
  function beatStop() {
    if (!beats.playing) return;
    beats.playing = false;
    if (beats.native) { beats.native = false; nativeCall("beatStop"); }
    if (beats.timer) { clearTimeout(beats.timer); beats.timer = 0; }
    var bus = beats.bus;
    beats.bus = null;
    if (bus) {
      // Hits already queued within the lookahead are faded out rather than cut with a click.
      try {
        var t = bus.ctx.currentTime;
        bus.gain.gain.cancelScheduledValues(t);
        bus.gain.gain.setValueAtTime(bus.gain.gain.value, t);
        bus.gain.gain.linearRampToValueAtTime(0, t + 0.02);
      } catch (e) {}
      setTimeout(function () { try { bus.gain.disconnect(); } catch (e) {} }, 150);
    }
    updatePlayChrome();
  }
  function beatsActive() { return beats.mode === "beats"; }
  document.addEventListener("visibilitychange", function () { if (document.hidden && !beats.native) beatStop(); });
  window.addEventListener("pagehide", beatStop);
  // The app stopped native sound (swipe-away, idle timeout, or task removed): show the beat as stopped.
  window.aplusNativeStopped = function () {
    nativeTaps = {};
    if (beats.native) { beats.native = false; beatStop(); }
  };
  // Notice Pause: silence is already done natively; just reflect it on the Play/Stop button.
  window.aplusNativePaused = function () {
    nativeTaps = {};
    if (!beats.playing) { updatePlayChrome(); return; }
    beats.playing = false;
    beats.native = false;
    if (beats.timer) { clearTimeout(beats.timer); beats.timer = 0; }
    updatePlayChrome();
  };
  // Notice Play: the app already resumed the beat if one was going; update the button only.
  window.aplusNativeResumed = function (id, bpm) {
    if (!id || !nativeBeat(id)) return;
    beats.id = id;
    if (typeof bpm === "number" && isFinite(bpm)) beats.bpm[id] = beatClampBpm(bpm, beatById(id).bpm);
    beats.playing = true;
    beats.native = true;
    beats.st = { step: 0, time: 0, ready: true };
    if (typeof setBeatSelection === "function") setBeatSelection(id);
    if (typeof syncTempoUI === "function") syncTempoUI();
    updatePlayChrome();
  };

  // Standard MIDI file -> { ppq, bpm, beatsPerBar, notes: [{ note, start, end }] } with times in beats.
  function parseMidi(buf) {
    var d = new DataView(buf), ppq = d.getUint16(12), ntr = d.getUint16(10), p = 14;
    var tempo = 500000, bpb = 4, raw = [];
    function vlq() { var v = 0, b; do { b = d.getUint8(p++); v = (v << 7) | (b & 0x7f); } while (b & 0x80); return v; }
    for (var tr = 0; tr < ntr; tr++) {
      var end = p + 8 + d.getUint32(p + 4), t = 0, run = 0, open = {};
      p += 8;
      while (p < end) {
        t += vlq();
        var st = d.getUint8(p);
        if (st & 0x80) p++; else st = run;
        if (st === 0xff) {
          var type = d.getUint8(p++), len = vlq();
          if (type === 0x51) tempo = (d.getUint8(p) << 16) | (d.getUint8(p + 1) << 8) | d.getUint8(p + 2);
          if (type === 0x58) bpb = d.getUint8(p) * 4 / Math.pow(2, d.getUint8(p + 1));
          p += len;
          continue;
        }
        if (st === 0xf0 || st === 0xf7) { p += vlq(); continue; }
        run = st;
        var hi = st & 0xf0, a = d.getUint8(p++), v = (hi === 0xc0 || hi === 0xd0) ? 0 : d.getUint8(p++);
        if (hi === 0x90 && v > 0) open[a] = t;
        else if ((hi === 0x80 || hi === 0x90) && open[a] != null) { raw.push({ note: a, start: open[a] / ppq, end: t / ppq }); delete open[a]; }
      }
      p = end;
    }
    raw.sort(function (x, y) { return x.start - y.start || x.note - y.note; });
    return { ppq: ppq, bpm: 60000000 / tempo, beatsPerBar: bpb, notes: raw };
  }

  // Play "Range" choices for a part whose notes run lo..hi (MIDI), plus Left / Right increments.
  //   keys:    base = the white keys that cover every note (old Tight); each +1 steps one white key further out.
  //   groups:  base = whole C-D-E and F-G-A-B groups holding any note; each +1 steps one group further out.
  //   octaves: base = the C at or below the lowest note to the C at or above the highest, at least one octave
  //            (old C Octave); each +1 steps one octave further out.
  // Keys draws a black key just outside either end as a half silhouette (see buildKeyboard);
  // Groups ends on group boundaries and Octaves on a clean C, with no half key past either end.
  function playKeyEdges(mode) { return mode === "keys"; }
  function playKeyRange(lo, hi, mode, left, right) {
    var low, high, i;
    left = Math.max(0, left | 0);
    right = Math.max(0, right | 0);
    if (mode === "keys") {
      low = snapLow(lo);
      high = snapHigh(hi);
      for (i = 0; i < left && low > 0; i++) low = snapLow(low - 1);
      for (i = 0; i < right && high < 127; i++) high = snapHigh(high + 1);
    } else if (mode === "groups") {
      var pl = lo % 12, ph = hi % 12;
      low = lo - pl + (pl >= 5 ? 5 : 0);
      high = hi - ph + (ph >= 5 ? 11 : 4);
      for (i = 0; i < left; i++) {
        var nl = low % 12 === 5 ? low - 5 : low - 7;
        if (nl < 0) break;
        low = nl;
      }
      for (i = 0; i < right; i++) {
        var nh = high % 12 === 4 ? high + 7 : high + 5;
        if (nh > 127) break;
        high = nh;
      }
    } else {
      mode = "octaves";
      low = lo - lo % 12;
      high = Math.max(low + 12, hi + (12 - hi % 12) % 12);
      for (i = 0; i < left && low - 12 >= 0; i++) low -= 12;
      for (i = 0; i < right && high + 12 <= 120; i++) high += 12;
    }
    return { low: Math.max(0, low), high: Math.min(127, high), edges: playKeyEdges(mode) };
  }
  var PLAY_KEYS_STORE_KEY = "aplus.playkeys.v1";
  var PLAY_KEYS_MODES = ["keys", "groups", "octaves"];
  var PLAY_KEYS_MAX = { keys: 14, groups: 6, octaves: 3 };
  var PLAY_KEYS_OLD = { tight: ["keys", 0, 0], plus: ["keys", 1, 1], groups: ["groups", 0, 0], coctave: ["octaves", 0, 0], octave: ["octaves", 0, 0] };
  function playKeysDefault() { return { mode: "octaves", left: 0, right: 0 }; }
  function playKeysClean(mode, left, right) {
    if (PLAY_KEYS_MODES.indexOf(mode) < 0) return playKeysDefault();
    var max = PLAY_KEYS_MAX[mode];
    left = Math.round(+left); right = Math.round(+right);
    if (!isFinite(left)) left = 0;
    if (!isFinite(right)) right = 0;
    return { mode: mode, left: Math.max(0, Math.min(max, left)), right: Math.max(0, Math.min(max, right)) };
  }
  // Stored as JSON { mode, left, right }; older plain-string choices migrate.
  function playKeysPref() {
    var raw;
    try { raw = localStorage.getItem(PLAY_KEYS_STORE_KEY); } catch (e) { return playKeysDefault(); }
    if (raw == null) return playKeysDefault();
    if (Object.prototype.hasOwnProperty.call(PLAY_KEYS_OLD, raw)) {
      var o = PLAY_KEYS_OLD[raw];
      return { mode: o[0], left: o[1], right: o[2] };
    }
    try {
      var j = JSON.parse(raw);
      if (j && typeof j === "object") return playKeysClean(j.mode, j.left, j.right);
    } catch (e) {}
    return playKeysDefault();
  }
  function savePlayKeysPref(pref) {
    try { localStorage.setItem(PLAY_KEYS_STORE_KEY, JSON.stringify(pref)); } catch (e) {}
  }
  function playKeysMode() { return playKeysPref().mode; }
  function applyPlayRange() {
    var pref = playKeysPref();
    var r = play.midi ? songKeyboardRange(play.midi.notes, pref.mode, pref.left, pref.right) : null;
    play.rangeLow = r ? r.low : null;
    play.rangeHigh = r ? r.high : null;
    if (typeof syncPlayKeysUI === "function") syncPlayKeysUI();
    if (document.body.classList.contains("mode-play")) rebuildKeyboard();
  }

  // Notes that start together form one step; wait mode holds at each step until all its keys are pressed.
  // Lowest–highest notes of the current rung, turned into the chosen Range (Keys, Groups or Octaves).
  function songKeyboardRange(notes, mode, left, right) {
    if (!notes || !notes.length) return null;
    var lo = Infinity, hi = -Infinity, i, n;
    for (i = 0; i < notes.length; i++) {
      n = notes[i].note;
      if (n < lo) lo = n;
      if (n > hi) hi = n;
    }
    return playKeyRange(lo, hi, mode, left, right);
  }

  function buildSteps(notes) {
    var steps = [];
    notes.forEach(function (n) {
      var last = steps[steps.length - 1];
      if (last && Math.abs(last.beat - n.start) < 1e-6) last.notes.push(n.note);
      else steps.push({ beat: n.start, notes: [n.note] });
    });
    return steps;
  }

  function songUrl(id, file) { return "songs/" + id + "/" + file + "?v=" + ASSET_VERSION; }
  function fetchJson(url) { return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + " " + r.status); return r.json(); }); }

  function option(sel, value, text) {
    var o = document.createElement("option");
    o.value = value;
    o.textContent = text;
    sel.appendChild(o);
  }

  function songOptionId(el) {
    return el ? (el.getAttribute("data-value") || "") : "";
  }

  function selectedSongId() {
    var opt = pe.song && pe.song.querySelector('[role="option"][aria-selected="true"]');
    return songOptionId(opt);
  }

  function scrollSelectedSongIntoView() {
    var opt = pe.song && pe.song.querySelector('[role="option"][aria-selected="true"]');
    if (!opt || typeof opt.scrollIntoView !== "function") return;
    try { opt.scrollIntoView({ block: "nearest", inline: "nearest" }); }
    catch (e) { opt.scrollIntoView(false); }
  }

  function setSongSelection(id) {
    if (!pe.song) return;
    var options = pe.song.querySelectorAll('[role="option"]');
    var i, opt, chosen = null, first = null;
    for (i = 0; i < options.length; i++) {
      opt = options[i];
      if (!first) first = opt;
      if (songOptionId(opt) === id) chosen = opt;
    }
    if (!chosen) chosen = first;
    for (i = 0; i < options.length; i++) {
      opt = options[i];
      opt.setAttribute("aria-selected", opt === chosen ? "true" : "false");
    }
    if (chosen) pe.song.setAttribute("aria-activedescendant", chosen.id || "");
    else pe.song.removeAttribute("aria-activedescendant");
    scrollSelectedSongIntoView();
  }

  function fillSongList() {
    if (!pe.song) return;
    pe.song.innerHTML = "";
    (play.index || []).forEach(function (s) {
      var o = document.createElement("div");
      o.setAttribute("role", "option");
      o.id = "play-song-" + s.id;
      o.setAttribute("data-value", s.id);
      o.textContent = s.title + " · " + s.score.toFixed(1);
      pe.song.appendChild(o);
    });
  }

  function loadSongIndex() {
    if (play.index) return Promise.resolve(play.index);
    return fetchJson("songs/index.json?v=" + ASSET_VERSION).then(function (idx) {
      // Easiest first by the catalog's 0-10 score, then by title; no level labels.
      play.index = (idx.songs || []).slice().sort(function (x, y) {
        return (x.score - y.score) || String(x.title).localeCompare(String(y.title));
      });
      fillSongList();
      var first = play.index[0] ? play.index[0].id : "";
      setSongSelection(first);
      return selectSong(first);
    }).catch(function (e) { logEvent("Songs failed to load: " + e.message); });
  }

  function selectSong(id) {
    setSongSelection(id);
    return fetchJson(songUrl(id, "song.json")).then(function (song) {
      play.song = song;
      pe.rung.innerHTML = "";
      RUNG_FILES.forEach(function (rf) {
        if (!song.files[rf[1]]) return;
        // Label and the rung's highest 0-10 score across the song's phrases.
        var label = rf[0], score = 0;
        (song.phrases || []).forEach(function (ph) {
          ph.ladder.forEach(function (r) { if (r.id === rf[0]) { label = r.label; score = Math.max(score, r.score); } });
        });
        option(pe.rung, rf[0], label + " · " + score.toFixed(1));
      });
      return selectRung(pe.rung.value);
    });
  }

  function selectRung(rungId) {
    var file = RUNG_FILES.filter(function (rf) { return rf[0] === rungId; })[0];
    var name = play.song.files[file[1]];
    return fetch(songUrl(play.song.id, name)).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
      play.rung = rungId;
      play.midi = parseMidi(buf);
      play.steps = buildSteps(play.midi.notes);
      play.endBeat = play.midi.notes.reduce(function (m, n) { return Math.max(m, n.end); }, 0);
      applyPlayRange();
      restartPlay();
    });
  }

  function canResume() {
    return !beatsActive() && !!play.midi && play.step < play.steps.length && play.beat > -effectiveLeadInBeats();
  }

  function updateStartLabel() {
    var midSong = canResume();
    if (pe.toggle) pe.toggle.textContent = beatsActive() ? (beats.playing ? "Stop" : "Play") : (midSong ? "Resume" : "Play");
    // Restart only once a song is under way (paused mid-song); otherwise Start sits alone, centered (CSS).
    if (pe.restart) {
      pe.restart.disabled = !midSong;
      pe.restart.hidden = !midSong;
    }
  }

  function focusEl(el) {
    if (!el || typeof el.focus !== "function") return;
    try { el.focus({ preventScroll: true }); }
    catch (err) { el.focus(); }
  }

  function syncPlayViewport() {
    var on = document.body.classList.contains("mode-play");
    document.documentElement.classList.toggle("mode-play", on);
    if (on && window.scrollTo) window.scrollTo(0, 0);
    if (on) requestAnimationFrame(function () { drawHighway(); });
  }

  function placeSoundControls(inPlay) {
    var sound = els.soundControls;
    var soundPanel = document.getElementById("play-panel-sound");
    var topTools = document.querySelector(".top-tools");
    var tabs = document.getElementById("mode-switch");
    if (!sound) return;
    if (inPlay && soundPanel) {
      soundPanel.appendChild(sound);
      var micBox = document.getElementById("play-mic");
      if (micBox) soundPanel.appendChild(micBox); // Mic Monitor sits below the volume bar
    } else if (!inPlay && topTools && tabs) {
      topTools.insertBefore(sound, tabs);
    }
  }

  function updatePlayChrome() {
    var inPlay = document.body.classList.contains("mode-play");
    var sheetOpen = !!(inPlay && pe.sheet && !pe.sheet.hidden);
    updateStartLabel();
    syncPlayViewport();
    if (!pe.pause) return;
    if (!inPlay) {
      pe.pause.hidden = true;
    } else if (play.playing) {
      pe.pause.hidden = false;
      pe.pause.textContent = "Pause";
      pe.pause.setAttribute("aria-label", "Pause.");
    } else if ((game && game.on) || (ntn && ntn.on) || (simon && simon.on)) {
      pe.pause.hidden = true;
    } else if (beatsActive() && beats.playing) {
      pe.pause.hidden = false;
      pe.pause.textContent = "Stop";
      pe.pause.setAttribute("aria-label", "Stop the beat.");
    } else if (!sheetOpen) {
      pe.pause.hidden = false;
      pe.pause.textContent = beatsActive() ? "Beats" : "Songs";
      pe.pause.setAttribute("aria-label", beatsActive() ? "Beat options." : "Song options.");
    } else {
      pe.pause.hidden = true;
    }
  }

  function playMenuEl() { return document.getElementById("play-menu"); }
  function playBackEl() { return document.getElementById("play-menu-back"); }
  function playTitleEl() { return document.getElementById("play-panel-title"); }

  function showPlayMenu(opts) {
    sheetTab = "menu";
    var menu = playMenuEl(), back = playBackEl(), title = playTitleEl(), i, panel;
    if (menu) menu.hidden = false;
    if (back) back.hidden = true;
    if (title) { title.hidden = true; title.textContent = ""; }
    for (i = 0; i < SHEET_TABS.length; i++) {
      panel = document.getElementById("play-panel-" + SHEET_TABS[i]);
      if (panel) panel.hidden = true;
    }
    if (!opts || opts.history !== false) setPlayHistory(null);
    if (opts && opts.focus !== false) {
      var btn = (opts && opts.focusId && document.getElementById(opts.focusId))
        || (menu && menu.querySelector("button"));
      if (btn) focusEl(btn);
    }
  }

  function openPlayPanel(id, opts) {
    if (SHEET_MENU_IDS.indexOf(id) === -1) return;
    if (id === "songs" || id === "beats") { setLibMode(id); id = "music"; sheetTab = beatsActive() ? "beats" : "songs"; }
    else if (id === "music") sheetTab = beatsActive() ? "beats" : "songs";
    else sheetTab = id;
    var tab = sheetTab;
    var menu = playMenuEl(), back = playBackEl(), title = playTitleEl(), i, name, panel, on;
    if (menu) menu.hidden = true;
    if (back) back.hidden = false;
    if (title) {
      title.hidden = false;
      title.textContent = SHEET_TAB_LABELS[tab] || "";
    }
    for (i = 0; i < SHEET_TABS.length; i++) {
      name = SHEET_TABS[i];
      panel = document.getElementById("play-panel-" + name);
      if (panel) panel.hidden = name !== id;
    }
    if (!opts || opts.history !== false) {
      if (pe.sheet && !pe.sheet.hidden && !play.playing) setPlayHistory("panel");
    }
    if (id === "arcade") arcadeTab("list");
    if (id === "test" && typeof fitSlots === "function") fitSlots();
    if (id === "music") scrollSelectedSongIntoView();
    if (id === "sound") setSoundTab(soundIsSample() ? "samples" : "tones");
    if (!opts || opts.focus !== false) {
      if (back) focusEl(back);
    }
  }

  /* list → panel and Play → highway push history so Android back
     (WebView goBack) returns to the list. playHist is null, "panel", or "highway". */
  var playHist = null;
  var playHistIgnore = 0;
  var playHistWant = null;
  function setPlayHistory(want) {
    playHistWant = want;
    if (playHistIgnore > 0) return;
    if (playHist === want) return;
    if (want && !playHist) {
      try { history.pushState({ aplusPlay: want }, ""); playHist = want; } catch (e) {}
      return;
    }
    if (want && playHist && playHist !== want) {
      try { history.replaceState({ aplusPlay: want }, ""); playHist = want; } catch (e) {}
      return;
    }
    if (!want && playHist) {
      playHist = null;
      playHistIgnore++;
      try { history.back(); } catch (e) { playHistIgnore--; }
    }
  }
  function dropPlayHistory() { setPlayHistory(null); }
  window.addEventListener("popstate", function () {
    if (playHistIgnore > 0) {
      playHistIgnore--;
      playHist = null;
      if (playHistWant && !playHist) {
        try { history.pushState({ aplusPlay: playHistWant }, ""); playHist = playHistWant; } catch (e) {}
      }
      return;
    }
    playHist = null;
    playHistWant = null;
    if (!document.body.classList.contains("mode-play") || !pe.sheet) return;
    if (play.playing) {
      setPlaying(false);
      setPlaySheet(true);
    } else if (pe.sheet.hidden) {
      setPlaySheet(true);
    } else if (sheetTab !== "menu" && !arcadeBack()) {
      showPlayMenu();
    }
  });

  function setPlaySheet(open, fromTest) {
    if (!pe.sheet) return;
    if (!document.body.classList.contains("mode-play")) open = false;
    var opening = open && pe.sheet.hidden;
    var closing = !open && !pe.sheet.hidden;
    pe.sheet.hidden = !open;
    if (opening) showPlayMenu({ history: false, focus: false });
    if (pe.canvas) pe.canvas.setAttribute("aria-hidden", open ? "true" : "false");
    updatePlayChrome();
    if (opening) {
      dropPlayHistory();
      var first = document.querySelector("#play-menu button");
      if (first) focusEl(first);
    } else if (closing && pe.pause && !pe.pause.hidden) focusEl(pe.pause);
    if (closing && play.playing) setPlayHistory("highway");
  }

  function pausePlay() {
    if (!play.playing) return;
    setPlaying(false);
    setPlaySheet(true);
  }

  function startPlay() {
    if (play.step >= play.steps.length) restartPlay();
    setPlaying(true);
    setPlaySheet(false);
  }

  function setPlaying(on) {
    play.playing = on && !!play.midi;
    if (play.playing) { gameStop(false); ntnStop(false); simonStop(false); }
    if (!play.playing && fountainMode === "hits") fountainStopHeld();
    if (!play.playing) stopPlayback();
    if (play.playing && !play.raf) { play.last = performance.now(); play.raf = requestAnimationFrame(playFrame); }
    updatePlayChrome();
    drawHighway();
  }

  function restartPlay() {
    stopPlayback();
    play.beat = -effectiveLeadInBeats();
    play.step = 0;
    play.hit = {};
    setPlaying(false);
    if (document.body.classList.contains("mode-play")) setPlaySheet(true);
  }

  function stopPlayback() {
    Object.keys(play.sounding).forEach(function (n) { if (!state.held[n]) soundNoteOff(parseInt(n, 10)); });
    play.sounding = {};
  }

  function playFrame(now) {
    play.raf = 0;
    if (!play.playing) return;
    var dt = Math.min(0.1, (now - play.last) / 1000);
    play.last = now;
    var next = play.beat + dt * play.midi.bpm / 60 * play.rate;
    var s = play.steps[play.step];
    if (play.wait) {
      if (s && next > s.beat) next = s.beat;
    } else {
      // Play through: pass steps at tempo and sound them with the shared synth (if sound is on).
      while (s && s.beat <= next) {
        s.notes.forEach(function (n) { soundNoteOn(n, 80); play.sounding[n] = true; });
        play.step++;
        s = play.steps[play.step];
      }
      play.midi.notes.forEach(function (n) {
        if (play.sounding[n.note] && n.end <= next && n.end > play.beat && !state.held[n.note]) {
          soundNoteOff(n.note);
          delete play.sounding[n.note];
        }
      });
    }
    play.beat = next;
    if (play.step >= play.steps.length && play.beat >= play.endBeat) { setPlaying(false); setPlaySheet(true); return; }
    drawHighway();
    play.raf = requestAnimationFrame(playFrame);
  }

  // Called for every note-on (MIDI or on-screen tap).
  function playKey(note) {
    if (!play.playing || !play.wait) return;
    var s = play.steps[play.step];
    if (!s || s.notes.indexOf(note) < 0 || s.beat - play.beat > EARLY_BEATS) return;
    play.hit[note] = true;
    if (s.notes.every(function (n) { return play.hit[n]; })) {
      play.step++;
      play.hit = {};
      drawHighway();
    }
  }

  function nextNotes() {
    if (!play.playing || beatsActive() || !play.midi || !document.body.classList.contains("mode-play")) return [];
    var s = play.steps[play.step];
    return s ? s.notes.filter(function (n) { return !play.hit[n]; }) : [];
  }

  function lightNextKeys() {
    var want = nextNotes();
    var r = displayedRange();
    var key = want.join(",") + "|" + els.keyboard.childElementCount + r.low + "-" + r.high;
    if (key === play.lit) return;
    play.lit = key;
    var keys = els.keyboard.querySelectorAll(".key");
    for (var i = 0; i < keys.length; i++) {
      keys[i].classList.toggle("next", want.indexOf(parseInt(keys[i].dataset.note, 10)) >= 0);
      if (playGeo) setPlayKeyFill(keys[i]);
    }
  }

  // Perspective: d beats ahead maps to depth z; scale 1 at the keys, FAR_SCALE at the top.
  function depthScale(d) {
    var look = effectiveHighwayBeats();
    var z = Math.max(0, Math.min(look, d)) / look * (1 / FAR_SCALE - 1);
    return 1 / (1 + z);
  }

  // Height above the hit line for a note d beats ahead (straight down when flat).
  function depthY(d, H) {
    if (FAR_SCALE >= 1) return H * (1 - Math.max(0, Math.min(effectiveHighwayBeats(), d)) / effectiveHighwayBeats());
    return H * (depthScale(d) - FAR_SCALE) / (1 - FAR_SCALE);
  }

  function quadPath(g, xl0, xr0, yb, xl1, xr1, yt, rad) {
    g.beginPath();
    g.moveTo((xl0 + xr0) / 2, yb);
    g.arcTo(xr0, yb, xr1, yt, rad);
    g.arcTo(xr1, yt, xl1, yt, rad);
    g.arcTo(xl1, yt, xl0, yb, rad);
    g.arcTo(xl0, yb, xr0, yb, rad);
    g.closePath();
  }

  function cssThemeVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }
  function cssThemeRgb(name) {
    var raw = cssThemeVar(name), m = /^#([0-9a-f]{6})$/i.exec(raw), n, m2;
    if (m) { n = parseInt(m[1], 16); return { r: n >> 16, g: (n >> 8) & 255, b: n & 255 }; }
    m2 = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(raw);
    if (m2) return { r: +m2[1], g: +m2[2], b: +m2[3] };
    return { r: 224, g: 161, b: 90 };
  }
  function cssThemeRgba(name, a) {
    var c = cssThemeRgb(name);
    return "rgba(" + c.r + ", " + c.g + ", " + c.b + ", " + a + ")";
  }
  function cssThemeShade(name, towardBlack) {
    var c = cssThemeRgb(name), k = 1 - towardBlack;
    return "rgb(" + Math.round(c.r * k) + ", " + Math.round(c.g * k) + ", " + Math.round(c.b * k) + ")";
  }

  function drawHighway() {
    var cv = pe.canvas;
    lightNextKeys();
    if (!document.body.classList.contains("mode-play")) return;
    var dpr = window.devicePixelRatio || 1;
    var r = cv.getBoundingClientRect();
    var w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    var g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, r.width, r.height);
    play.drawn = 0;
    var H = r.height;
    // Key columns from the live keyboard, so notes land on the keys after any scroll or resize.
    var cols = {}, edges = [];
    var keys = els.keyboard.querySelectorAll(".key");
    var sr = els.kbScroll.getBoundingClientRect();
    var kbX = sr.left - r.left + els.keyboard.offsetLeft - els.kbScroll.scrollLeft;
    var geo = playGeo, i, black, kx, kw, note, backL, backR;
    if (play3dActive() && play3d.screenBack) {
      var cv3 = play3d.canvas.getBoundingClientRect();
      function hx(localX) { return cv3.left - r.left + localX; }
      var halfW = play3d.world && play3d.world.halfW, len = play3d.world && play3d.world.len;
      var bH = (play3d.world && (play3d.world.blackH || play3d.world.thick)) || 0;
      var pL = halfW != null ? play3dProject(play3dKx(-halfW), bH, -len) : null;
      var pR = halfW != null ? play3dProject(play3dKx(halfW), bH, -len) : null;
      backL = pL ? hx(pL.x) : 0;
      backR = pR ? hx(pR.x) : r.width;
      for (i = 0; i < keys.length; i++) {
        note = +keys[i].dataset.note;
        black = keys[i].classList.contains("black");
        var sb = play3d.screenBack[note];
        if (sb) { kx = hx(sb.l); kw = sb.r - sb.l; }
        else { kx = 0; kw = 0; }
        cols[keys[i].dataset.note] = { x: kx, w: kw, black: black };
        if (!black) edges.push(kx);
      }
      kbX = backL;
    } else if (geo) {
      function sx(x) {
        var kb = els.keyboard.getBoundingClientRect();
        return kb.left - r.left + (x / geo.viewW) * kb.width;
      }
      backL = sx(playX0(geo, geo.yBack));
      backR = sx(playX0(geo, geo.yBack) + playWidthAt(geo, geo.yBack));
      for (i = 0; i < keys.length; i++) {
        note = +keys[i].dataset.note;
        black = keys[i].classList.contains("black");
        if (black) {
          var bspan = playBlackSpan(geo, +keys[i].getAttribute("data-boundary"), geo.yBack);
          kx = sx(bspan.l); kw = sx(bspan.r) - kx;
        } else {
          var wi = geo.whites.indexOf(note);
          kx = sx(playWhiteX(geo, wi, geo.yBack));
          kw = sx(playWhiteX(geo, wi + 1, geo.yBack)) - kx;
        }
        cols[keys[i].dataset.note] = { x: kx, w: kw, black: black };
        if (!black) edges.push(kx);
      }
      kbX = backL;
    } else {
      for (i = 0; i < keys.length; i++) {
        black = keys[i].classList.contains("black");
        kx = kbX + keys[i].offsetLeft;
        cols[keys[i].dataset.note] = { x: kx, w: keys[i].offsetWidth, black: black };
        if (!black) edges.push(kx);
      }
      backL = kbX;
      backR = kbX + els.keyboard.offsetWidth;
    }
    var nearL = Math.max(0, backL), nearR = Math.min(r.width, backR);
    var cx = (nearL + nearR) / 2;
    function xAt(x, s) { return cx + (x - cx) * s; }

    if (nearR > nearL) {
      // Lane board: a trapezoid over the keyboard that narrows toward the top.
      var board = g.createLinearGradient(0, 0, 0, H);
      board.addColorStop(0, cssThemeRgba("--key-white", 0.015));
      board.addColorStop(1, cssThemeRgba("--key-white", 0.06));
      g.fillStyle = board;
      g.beginPath();
      g.moveTo(nearL, H); g.lineTo(nearR, H);
      g.lineTo(xAt(nearR, Math.min(1, FAR_SCALE)), 0); g.lineTo(xAt(nearL, Math.min(1, FAR_SCALE)), 0);
      g.closePath(); g.fill();
      g.lineWidth = 1;
      g.strokeStyle = cssThemeRgba("--key-white", 0.06);
      g.beginPath();
      for (var e = 1; e < edges.length; e++) {
        g.moveTo(edges[e], H); g.lineTo(xAt(edges[e], Math.min(1, FAR_SCALE)), 0);
      }
      g.stroke();
      g.strokeStyle = cssThemeRgba("--key-white", 0.16);
      g.beginPath();
      g.moveTo(nearL, H); g.lineTo(xAt(nearL, Math.min(1, FAR_SCALE)), 0);
      g.moveTo(nearR, H); g.lineTo(xAt(nearR, Math.min(1, FAR_SCALE)), 0);
      g.stroke();
    }
    if (play.midi && !beatsActive()) {
      g.strokeStyle = cssThemeRgba("--key-white", 0.09);
      g.lineWidth = 1;
      g.beginPath();
      for (var bar = Math.ceil(play.beat / play.midi.beatsPerBar) * play.midi.beatsPerBar; bar <= play.beat + effectiveHighwayBeats(); bar += play.midi.beatsPerBar) {
        var bs = depthScale(bar - play.beat), by = Math.round(depthY(bar - play.beat, H)) + 0.5;
        g.moveTo(xAt(nearL, bs), by); g.lineTo(xAt(nearR, bs), by);
      }
      g.stroke();
      var cur = play.steps[play.step];
      g.textAlign = "center";
      play.midi.notes.forEach(function (n) {
        var c = cols[n.note];
        var d0 = n.start - play.beat, d1 = n.end - play.beat;
        if (!c || d1 < 0 || d0 > effectiveHighwayBeats()) return;
        var s0 = depthScale(d0), s1 = depthScale(d1);
        var yb = depthY(d0, H) - 0.5, yt = depthY(d1, H) + 1;
        if (yb - yt <= 1) return;
        var done = n.end <= play.beat;
        var isNext = cur && Math.abs(n.start - cur.beat) < 1e-6 && !play.hit[n.note];
        var xl = c.x + 1.5, xr = c.x + Math.max(4.5, c.w - 1.5);
        var xl0 = xAt(xl, s0), xr0 = xAt(xr, s0), xl1 = xAt(xl, s1), xr1 = xAt(xr, s1);
        // Hollow bars: translucent theme tint inside a crisp theme-colored border.
        var lh = n.note < 60;
        quadPath(g, xl0, xr0, yb, xl1, xr1, yt, Math.min(4 * s0, (xr0 - xl0) / 3, (yb - yt) / 2));
        g.globalAlpha = done ? 0.25 : 1;
        g.fillStyle = cssThemeRgba("--accent", isNext ? (lh ? 0.24 : 0.3) : (lh ? 0.12 : 0.18));
        g.fill();
        g.globalAlpha = done ? 0.3 : (isNext ? 1 : 0.95);
        g.strokeStyle = isNext ? cssThemeVar("--glow") : (lh ? cssThemeShade("--accent", 0.185) : cssThemeVar("--accent"));
        g.lineWidth = isNext ? 2.25 : 1.75;
        g.stroke();
        var fs = Math.round(Math.max(9, Math.min(12, 12 * s0)));
        if (xr0 - xl0 >= 12 && yb - yt >= fs + 6) {
          g.globalAlpha = done ? 0.35 : 1;
          g.fillStyle = cssThemeVar("--text") || "#f5ede3";
          g.font = "600 " + fs + "px system-ui, sans-serif";
          g.fillText(noteName(n.note).replace(/-?\d+$/, ""), (xl0 + xr0) / 2, yb - 5);
        }
        play.drawn++;
      });
      g.globalAlpha = 1;
    }
    if (nearR > nearL) {
      // Hit line along the top of the keys.
      g.strokeStyle = cssThemeRgba("--key-white", 0.32);
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(nearL, H - 0.5); g.lineTo(nearR, H - 0.5); g.stroke();
    }
    var msg = beatsActive() || (game && game.on) || (ntn && ntn.on) || (simon && simon.on) ? "" : !play.midi ? "Loading song…" : (!play.playing && play.beat <= -effectiveLeadInBeats() ? "Press Play." :
      (!play.playing && play.step >= play.steps.length ? "Done. Press Play to play again." : ""));
    if (msg) {
      g.fillStyle = cssThemeVar("--text-dim") || "#b5a89a";
      g.font = "500 14px system-ui, sans-serif";
      g.textAlign = "center";
      g.fillText(msg, r.width / 2, Math.round(H / 2));
    }
  }

  function setMode(mode, remember) {
    var on = mode === "play";
    document.body.classList.toggle("mode-play", on);
    document.documentElement.classList.toggle("mode-play", on);
    placeSoundControls(on);
    if (on && window.scrollTo) window.scrollTo(0, 0);
    pe.modeKeyboard.setAttribute("aria-selected", on ? "false" : "true");
    pe.modePlay.setAttribute("aria-selected", on ? "true" : "false");
    pe.modeKeyboard.tabIndex = on ? -1 : 0;
    pe.modePlay.tabIndex = on ? 0 : -1;
    if (remember !== false) { try { localStorage.setItem(MODE_STORE_KEY, mode); } catch (e) {} }
    if (!on) { setPlaying(false); beatStop(); gameStop(false); ntnStop(false); simonStop(false); dropPlayHistory(); setPlaySheet(false); }
    fitLandscapeKeys();
    rebuildKeyboard();
    if (on) { loadSongIndex(); setPlaySheet(true, remember !== false); }
    else fitSlots();
    drawHighway();
  }

  if (pe.modeKeyboard) pe.modeKeyboard.addEventListener("click", function () { setMode("play", false); });
  if (pe.modePlay) pe.modePlay.addEventListener("click", function () { setMode("play", false); });
  (function bindPlayMenu() {
    var menu = playMenuEl(), back = playBackEl();
    if (menu) {
      menu.addEventListener("click", function (e) {
        var btn = e.target.closest("[data-play-panel]");
        if (!btn || !menu.contains(btn)) return;
        openPlayPanel(btn.getAttribute("data-play-panel"));
      });
    }
    if (back) back.addEventListener("click", function () { if (!arcadeBack()) showPlayMenu(); });
  })();
  // Full screen: the button shows only where the browser allows it; the resize that follows re-fits the keys.
  var fsBtn = document.getElementById("play-fullscreen"), docEl = document.documentElement;
  var fsEnter = docEl.requestFullscreen || docEl.webkitRequestFullscreen;
  var fsExit = document.exitFullscreen || document.webkitExitFullscreen;
  function fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  function syncFullscreen() {
    var on = !!fsElement();
    fsBtn.setAttribute("aria-pressed", on ? "true" : "false");
    fsBtn.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
  }
  if (fsBtn && fsEnter && fsExit && (document.fullscreenEnabled || document.webkitFullscreenEnabled)) {
    fsBtn.hidden = false;
    fsBtn.addEventListener("click", function () {
      var r = fsElement() ? fsExit.call(document) : fsEnter.call(docEl);
      if (r && r.catch) r.catch(syncFullscreen);
    });
    document.addEventListener("fullscreenchange", syncFullscreen);
    document.addEventListener("webkitfullscreenchange", syncFullscreen);
    syncFullscreen();
  }
  if (pe.song) {
    pe.song.addEventListener("click", function (e) {
      var opt = e.target.closest('[role="option"]');
      if (!opt || !pe.song.contains(opt)) return;
      var id = songOptionId(opt);
      if (id && id !== selectedSongId()) selectSong(id);
      else if (id) setSongSelection(id);
    });
    pe.song.addEventListener("keydown", function (e) {
      var options = pe.song.querySelectorAll('[role="option"]');
      if (!options.length) return;
      var cur = pe.song.querySelector('[role="option"][aria-selected="true"]');
      var idx = Array.prototype.indexOf.call(options, cur);
      if (idx < 0) idx = 0;
      var next = idx;
      if (e.key === "ArrowDown") next = Math.min(options.length - 1, idx + 1);
      else if (e.key === "ArrowUp") next = Math.max(0, idx - 1);
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = options.length - 1;
      else return;
      e.preventDefault();
      var id = songOptionId(options[next]);
      if (id && id !== selectedSongId()) selectSong(id);
      else setSongSelection(id);
    });
  }
  pe.rung.addEventListener("change", function () { selectRung(pe.rung.value); });
  pe.toggle.addEventListener("click", function () {
    if (!beatsActive()) { startPlay(); return; }
    if (beats.playing) beatStop(); else beatStart();
  });
  pe.restart.addEventListener("click", restartPlay);

  /* ---- Songs | Beats switch, beat list and the BPM tempo (Music tab) ---- */
  function loadBeatPrefs() {
    try {
      var v = JSON.parse(localStorage.getItem(BEAT_STORE_KEY) || "null");
      if (!v || typeof v !== "object") return;
      if (v.mode === "beats" || v.mode === "songs") beats.mode = v.mode;
      if (typeof v.id === "string" && beatById(v.id).id === v.id) beats.id = v.id;
      if (v.bpm && typeof v.bpm === "object") {
        BEATS.forEach(function (b) { if (typeof v.bpm[b.id] === "number") beats.bpm[b.id] = beatClampBpm(v.bpm[b.id], b.bpm); });
      }
    } catch (e) {}
  }
  function saveBeatPrefs() {
    try { localStorage.setItem(BEAT_STORE_KEY, JSON.stringify({ mode: beats.mode, id: beats.id, bpm: beats.bpm })); } catch (e) {}
  }
  function fillBeatList() {
    if (!pe.beat) return;
    pe.beat.innerHTML = "";
    BEATS.forEach(function (b) {
      var o = document.createElement("div");
      o.setAttribute("role", "option");
      o.id = "play-beat-" + b.id;
      o.setAttribute("data-value", b.id);
      o.textContent = b.name + " · " + b.meter;
      pe.beat.appendChild(o);
    });
  }
  function setBeatSelection(id) {
    if (!pe.beat) return;
    var options = pe.beat.querySelectorAll('[role="option"]'), chosen = null, i;
    for (i = 0; i < options.length; i++) if (options[i].getAttribute("data-value") === id) chosen = options[i];
    if (!chosen) chosen = options[0] || null;
    for (i = 0; i < options.length; i++) options[i].setAttribute("aria-selected", options[i] === chosen ? "true" : "false");
    if (chosen) pe.beat.setAttribute("aria-activedescendant", chosen.id);
    if (chosen && !pe.beat.hidden && typeof chosen.scrollIntoView === "function") {
      try { chosen.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (e) { chosen.scrollIntoView(false); }
    }
  }
  function syncTempoUI() {
    if (!pe.tempo) return;
    if (beatsActive()) {
      if (!BEATS.length) return; // saved Beats mode at boot: sound.json fills BEATS, then syncs again
      var bpm = beatBpmFor(beats.id);
      pe.tempo.min = BEAT_BPM_MIN; pe.tempo.max = BEAT_BPM_MAX; pe.tempo.step = 1;
      pe.tempo.value = bpm;
      pe.tempo.setAttribute("aria-valuetext", bpm + " beats per minute");
      pe.tempoOut.textContent = bpm + " BPM";
    } else {
      var pct = Math.round(play.rate * 100);
      pe.tempo.min = 50; pe.tempo.max = 150; pe.tempo.step = 5;
      pe.tempo.value = pct;
      pe.tempo.removeAttribute("aria-valuetext");
      pe.tempoOut.textContent = pe.tempo.value + "%";
    }
    if (pe.tempoRow) pe.tempoRow.setAttribute("data-lib", beats.mode);
  }
  function syncLibUI(initial) {
    var on = beatsActive();
    Array.prototype.forEach.call(document.querySelectorAll('#play-lib-row input[name="play-lib"]'), function (r) {
      r.checked = r.value === beats.mode;
      r.setAttribute("aria-pressed", r.checked ? "true" : "false");
    });
    if (pe.song) pe.song.hidden = on;
    if (pe.beat) pe.beat.hidden = !on;
    if (pe.challenge) pe.challenge.hidden = on;
    setBeatSelection(beats.id);
    syncTempoUI();
    if (initial === true) return;
    updatePlayChrome();
    if (!on) scrollSelectedSongIntoView();
    drawHighway();
    lightNextKeys();
  }
  function setLibMode(mode, remember) {
    mode = mode === "beats" ? "beats" : "songs";
    if (mode === beats.mode) { syncLibUI(); return; }
    if (mode === beats.mode) { syncLibUI(); return; }
    if (mode === "beats") { if (play.playing) setPlaying(false); }
    else beatStop();
    beats.mode = mode;
    if (remember !== false) saveBeatPrefs();
    syncLibUI(true);
  }
  function selectBeat(id) {
    var b = beatById(id);
    var changed = b.id !== beats.id;
    beats.id = b.id;
    setBeatSelection(b.id);
    // Playing: the new pattern starts from its first step on the next tick; tempo follows the beat's own BPM.
    if (changed && beats.st) beats.st.step = 0;
    // Switching between a native and a web beat (or to another native one) restarts the loop there.
    if (changed && beats.playing && (beats.native || nativeBeat(b.id))) { beatStop(); beatStart(); }
    syncTempoUI();
    saveBeatPrefs();
  }
  // BPM is remembered per beat (in the same saved record as the mode and selected beat).
  function setBeatBpm(v, save) {
    var b = beatById(beats.id);
    beats.bpm[b.id] = beatClampBpm(v, b.bpm);
    if (beats.native && beats.playing) nativeCall("beatBpm", beats.bpm[b.id]);
    syncTempoUI();
    if (save !== false) saveBeatPrefs();
  }
  function onBeatListKey(e) {
    var options = pe.beat.querySelectorAll('[role="option"]');
    var cur = pe.beat.querySelector('[role="option"][aria-selected="true"]');
    var idx = Math.max(0, Array.prototype.indexOf.call(options, cur)), next = idx;
    if (e.key === "ArrowDown") next = Math.min(options.length - 1, idx + 1);
    else if (e.key === "ArrowUp") next = Math.max(0, idx - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = options.length - 1;
    else return;
    e.preventDefault();
    selectBeat(options[next].getAttribute("data-value"));
  }
  loadBeatPrefs();
  fillBeatList();
  if (pe.beat) {
    pe.beat.addEventListener("click", function (e) {
      var opt = e.target.closest('[role="option"]');
      if (opt && pe.beat.contains(opt)) selectBeat(opt.getAttribute("data-value"));
    });
    pe.beat.addEventListener("keydown", onBeatListKey);
  }
  Array.prototype.forEach.call(document.querySelectorAll('#play-lib-row input[name="play-lib"]'), function (r) {
    r.addEventListener("change", function () { if (r.checked) setLibMode(r.value); });
  });
  syncLibUI();
  // Sound: Tones | Samples only switches the view; the active sound changes only when a tone or sample is picked.
  function soundIsSample() {
    return audio.voice === SAMPLE_VOICE_ID || !!sampleLib.draftActive;
  }
  function setSoundTab(tab) {
    var samples = tab === "samples";
    Array.prototype.forEach.call(document.querySelectorAll('#play-sound-tab-row input[name="play-sound-tab"]'), function (r) {
      r.checked = (r.value === "samples") === samples;
      r.setAttribute("aria-pressed", r.checked ? "true" : "false");
    });
    var voice = document.getElementById("play-voice"), list = document.getElementById("play-samples"), rec = document.getElementById("play-sample");
    if (voice) voice.hidden = samples;
    if (list) list.hidden = !samples;
    if (rec) rec.hidden = !samples;
  }
  Array.prototype.forEach.call(document.querySelectorAll('#play-sound-tab-row input[name="play-sound-tab"]'), function (r) {
    r.addEventListener("change", function () { if (r.checked) setSoundTab(r.value); });
  });
  setSoundTab("tones");
  // Key height / front-edge handles: drag or arrow keys. Same pointer and key pattern for both.
  function persistKeyHeight(v) {
    var k = playKeyH;
    if (!k.view) return;
    try {
      var all = JSON.parse(localStorage.getItem(KEY_HEIGHT_STORE_KEY) || "{}");
      // Stored value is the playing height as of a 7px pad, so the back edge stays put across face sizes.
      all[k.land ? "land" : "port"] = +((v + (k.pad || 7) - 7) / k.view).toFixed(4);
      localStorage.setItem(KEY_HEIGHT_STORE_KEY, JSON.stringify(all));
    } catch (e) {}
  }
  function persistKeyFace(face, back) {
    var k = playKeyH;
    if (!k.view) return;
    try {
      var faces = JSON.parse(localStorage.getItem(KEY_FACE_STORE_KEY) || "{}");
      faces[k.land ? "land" : "port"] = +face.toFixed(1);
      localStorage.setItem(KEY_FACE_STORE_KEY, JSON.stringify(faces));
      // Keep the back edge where it is: the stored key height is the playing surface at a 7px pad.
      var all = JSON.parse(localStorage.getItem(KEY_HEIGHT_STORE_KEY) || "{}");
      all[k.land ? "land" : "port"] = +((back - 7) / k.view).toFixed(4);
      localStorage.setItem(KEY_HEIGHT_STORE_KEY, JSON.stringify(all));
    } catch (e) {}
  }
  function applyPlayHandleLayout() {
    if (play3dActive() && playGeo) play3dRefitView();
    else rebuildKeyboard();
  }
  function setKeyHeight(px, persist) {
    var k = playKeyH, f = playFaceH;
    if (!k.view) return;
    var v = Math.max(k.min, Math.min(k.max, px));
    var back = v + (k.pad || 7);
    var faceMax = Math.max(PLAY_FACE_MIN, back - k.min - PLAY_FACE_PAD);
    var face = Math.max(PLAY_FACE_MIN, Math.min(faceMax, f.now));
    var pad = facePad(face);
    v = Math.max(k.min, Math.min(k.max, back - pad));
    playKeyH.now = v;
    playKeyH.pad = pad;
    playFaceH.now = face;
    playFaceH.max = faceMax;
    applyPlayHandleLayout();
    if (persist !== false) persistKeyHeight(v);
  }
  function setKeyFace(px, persist) {
    var k = playKeyH, f = playFaceH;
    if (!k.view) return;
    var back = k.now + (k.pad || 7);
    var face = Math.max(f.min, Math.min(f.max, px));
    var pad = facePad(face);
    var keyH = Math.max(k.min, Math.min(k.max, back - pad));
    playFaceH.now = face;
    playKeyH.now = keyH;
    playKeyH.pad = pad;
    applyPlayHandleLayout();
    if (persist !== false) persistKeyFace(face, back);
  }
  function bindKeyHandle(el, get, set, step, min, max) {
    if (!el) return;
    var drag = null, raf = 0;
    el.addEventListener("pointerdown", function (e) {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      drag = { y: e.clientY, v: get() };
      playAdjusting = true;
      el.classList.add("dragging");
    });
    el.addEventListener("pointermove", function (e) {
      if (!drag) return;
      drag.want = drag.v + (drag.y - e.clientY);
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(function () { raf = 0; if (drag) set(drag.want, false); });
    });
    var end = function () {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (drag && drag.want != null) set(drag.want, true);
      drag = null;
      playAdjusting = false;
      el.classList.remove("dragging");
      // One rebuild on release refreshes the hidden SVG a11y layer and tilt/fit packing.
      if (document.body.classList.contains("mode-play")) rebuildKeyboard();
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("keydown", function (e) {
      var to = null, cur = get();
      if (e.key === "ArrowUp" || e.key === "ArrowRight") to = cur + step();
      else if (e.key === "ArrowDown" || e.key === "ArrowLeft") to = cur - step();
      else if (e.key === "PageUp") to = cur + step() * 5;
      else if (e.key === "PageDown") to = cur - step() * 5;
      else if (e.key === "Home") to = min();
      else if (e.key === "End") to = max();
      if (to == null) return;
      e.preventDefault();
      e.stopPropagation();
      set(to);
    });
  }
  bindKeyHandle(pe.keyHeight,
    function () { return playKeyH.now; }, setKeyHeight,
    function () { return playKeyH.view * 0.02; },
    function () { return playKeyH.min; }, function () { return playKeyH.max; });
  bindKeyHandle(pe.keyFace,
    function () { return playFaceH.now; }, setKeyFace,
    function () { return 2; },
    function () { return playFaceH.min; }, function () { return playFaceH.max; });

  pe.pause.addEventListener("click", function () {
    if (play.playing) pausePlay();
    else if (beats.playing) { beatStop(); setPlaySheet(true); }
    else setPlaySheet(true);
  });
  if (pe.midiConnect) {
    pe.midiConnect.addEventListener("click", function (e) {
      e.preventDefault();
      els.status.click();
    });
  }
  if (pe.midiMsg) {
    pe.midiMsg.addEventListener("click", function (e) {
      var link = e.target && e.target.closest && (e.target.closest(".reload-link") || e.target.closest(".scan-link"));
      if (!link) return;
      e.preventDefault();
      var orig = els.status.querySelector(link.classList.contains("reload-link") ? ".reload-link" : ".scan-link");
      if (orig) orig.click();
    });
  }
  syncPlayMidi();
  // Wait for me! / Real Time: either radio's change lands here; Wait for me! checked = wait. Saved like Display.
  var PLAY_WAIT_STORE_KEY = "aplus.playwait.v1";
  var waitRow = document.getElementById("play-wait-row");
  try { if (localStorage.getItem(PLAY_WAIT_STORE_KEY) === "real") waitRow.querySelector('input[value="real"]').checked = true; } catch (e) {}
  play.wait = pe.wait.checked;
  waitRow.addEventListener("change", function () {
    play.wait = pe.wait.checked; play.hit = {}; stopPlayback();
    try { localStorage.setItem(PLAY_WAIT_STORE_KEY, play.wait ? "wait" : "real"); } catch (e) {}
  });

  function syncPlayKeysUI() {
    var pref = playKeysPref();
    if (pe.keys) {
      Array.prototype.forEach.call(pe.keys.querySelectorAll('input[name="play-keys"]'), function (r) {
        r.checked = r.value === pref.mode;
      });
    }
    var notes = play.midi && play.midi.notes;
    ["left", "right"].forEach(function (side) {
      var dec = document.getElementById("play-range-" + side + "-dec");
      var inc = document.getElementById("play-range-" + side + "-inc");
      var out = document.getElementById("play-range-" + side + "-out");
      var v = pref[side];
      if (out) out.textContent = String(v);
      if (dec) dec.disabled = v <= 0;
      if (inc) {
        var stop = v >= PLAY_KEYS_MAX[pref.mode];
        if (!stop && notes && notes.length) {
          var now = songKeyboardRange(notes, pref.mode, pref.left, pref.right);
          var next = songKeyboardRange(notes, pref.mode, pref.left + (side === "left" ? 1 : 0), pref.right + (side === "right" ? 1 : 0));
          stop = now.low === next.low && now.high === next.high;
        }
        inc.disabled = stop;
      }
    });
  }
  function setPlayKeysPref(pref) {
    savePlayKeysPref(playKeysClean(pref.mode, pref.left, pref.right));
    syncPlayKeysUI();
    applyPlayRange();
  }
  if (pe.keys) {
    Array.prototype.forEach.call(pe.keys.querySelectorAll('input[name="play-keys"]'), function (r) {
      r.addEventListener("change", function () {
        if (!r.checked) return;
        // Switching Keys / Groups / Octaves starts again from 0 / 0.
        setPlayKeysPref({ mode: r.value, left: 0, right: 0 });
      });
    });
    ["left", "right"].forEach(function (side) {
      [["dec", -1], ["inc", 1]].forEach(function (d) {
        var b = document.getElementById("play-range-" + side + "-" + d[0]);
        if (!b) return;
        b.addEventListener("click", function () {
          var pref = playKeysPref();
          pref[side] += d[1];
          setPlayKeysPref(pref);
        });
      });
    });
    syncPlayKeysUI();
  }
  function syncKeyPropSliders() {
    var land = !!(playKeyH && playKeyH.land);
    var prop = loadKeyProp(land);
    var viewH = (playKeyH && playKeyH.view) || window.innerHeight || 0;
    var b = document.getElementById("play-black-len"), bo = document.getElementById("play-black-len-out");
    var h = document.getElementById("play-white-h"), ho = document.getElementById("play-white-h-out");
    if (h) {
      var minH = playWhiteHMin(land, viewH), capH = playWhiteHCap(land);
      h.min = String(minH);
      h.max = String(capH);
      h.value = String(prop.whiteH);
      h.setAttribute("aria-valuemin", String(minH));
      h.setAttribute("aria-valuemax", String(capH));
      h.setAttribute("aria-valuenow", String(prop.whiteH));
      h.setAttribute("aria-valuetext", keyPropText("whiteH", prop.whiteH, land) + " of the screen");
      if (ho) ho.textContent = keyPropText("whiteH", prop.whiteH, land);
    }
    if (b) {
      b.value = String(prop.blackLen);
      b.setAttribute("aria-valuemin", String(PLAY3D_BLACK_LEN_MIN));
      b.setAttribute("aria-valuemax", String(PLAY3D_BLACK_LEN_MAX));
      b.setAttribute("aria-valuenow", String(prop.blackLen));
      b.setAttribute("aria-valuetext", keyPropText("blackLen", prop.blackLen) + " of the white key");
      if (bo) bo.textContent = keyPropText("blackLen", prop.blackLen);
    }
  }
  var keyPropRaf = 0;
  function readKeyPropSliders(e) {
    var b = document.getElementById("play-black-len");
    var h = document.getElementById("play-white-h");
    var land = !!(playKeyH && playKeyH.land);
    var prev = playLiveProp ? {
      blackLen: clampBlackLen(playLiveProp.blackLen),
      width: playLiveProp.width != null ? clampKeyWidth(playLiveProp.width) : loadKeyProp(land).width,
      whiteH: playLiveProp.whiteH != null ? clampWhiteH(playLiveProp.whiteH, land) : loadKeyProp(land).whiteH
    } : loadKeyProp(land);
    var next = { blackLen: prev.blackLen, width: prev.width, whiteH: prev.whiteH };
    var target = e && e.target;
    if (!target || target === b) next.blackLen = clampBlackLen(b ? +b.value : next.blackLen);
    if (!target || target === h) next.whiteH = clampWhiteH(h ? +h.value : next.whiteH, land);
    return next;
  }
  function apply2dKeyProps() {
    var kb = els.keyboard;
    if (!kb) return;
    var land = !!(playKeyH && playKeyH.land);
    var next = playLiveProp || loadKeyProp(land);
    var blackLen = clampBlackLen(next.blackLen);
    kb.style.setProperty("--black-len", (blackLen * 100).toFixed(2) + "%");
    var scrollW = els.kbScroll.clientWidth || 360;
    var whites = kb.querySelectorAll(".key.white");
    var whiteCount = whites.length || 1;
    var whiteW = Math.max(16, (scrollW - 8) / whiteCount);
    var viewH = window.innerHeight || (playKeyH && playKeyH.view) || 0;
    var share = clampWhiteH(next.whiteH, land, viewH);
    var maxH = playWhiteHCap(land) * viewH;
    var height = Math.max(PLAY_KEY_MIN_PX, Math.min(maxH, share * viewH));
    kb.style.height = Math.round(height) + "px";
    kb.style.width = (whiteW * whiteCount) + "px";
    if (playKeyH) playKeyH.now = height;
    if (typeof drawHighway === "function") drawHighway();
  }
  function applyKeyPropLive() {
    keyPropRaf = 0;
    var next = playLiveProp || readKeyPropSliders();
    playLiveProp = next;
    var land = !!(playKeyH && playKeyH.land);
    var b = document.getElementById("play-black-len"), bo = document.getElementById("play-black-len-out");
    var h = document.getElementById("play-white-h"), ho = document.getElementById("play-white-h-out");
    if (h) {
      h.setAttribute("aria-valuenow", String(next.whiteH));
      h.setAttribute("aria-valuetext", keyPropText("whiteH", next.whiteH, land) + " of the screen");
      if (ho) ho.textContent = keyPropText("whiteH", next.whiteH, land);
    }
    if (b) {
      b.setAttribute("aria-valuenow", String(next.blackLen));
      b.setAttribute("aria-valuetext", keyPropText("blackLen", next.blackLen) + " of the white key");
      if (bo) bo.textContent = keyPropText("blackLen", next.blackLen);
    }
    if (document.body.classList.contains("mode-play")) apply2dKeyProps();
  }
  function onKeyPropInput(e) {
    playAdjusting = true;
    playLiveProp = readKeyPropSliders(e);
    if (keyPropRaf) return;
    keyPropRaf = requestAnimationFrame(applyKeyPropLive);
  }
  function onKeyPropChange(e) {
    if (keyPropRaf) { cancelAnimationFrame(keyPropRaf); keyPropRaf = 0; }
    var next = readKeyPropSliders(e);
    playLiveProp = next;
    saveKeyProp(next.blackLen, next.width, next.whiteH);
    playLiveProp = null;
    playAdjusting = false;
    syncKeyPropSliders();
    if (document.body.classList.contains("mode-play")) apply2dKeyProps();
  }
  function flushKeyProp() {
    if (keyPropRaf) { cancelAnimationFrame(keyPropRaf); keyPropRaf = 0; applyKeyPropLive(); }
  }
  function resetKeyPropsForOrientation() {
    var land = !!(playKeyH && playKeyH.land);
    var prev = loadKeyProp(land);
    var next = { blackLen: PLAY3D_BLACK_LEN_DEF, width: prev.width, whiteH: playWhiteHCap(land) };
    if (keyPropRaf) { cancelAnimationFrame(keyPropRaf); keyPropRaf = 0; }
    playLiveProp = next;
    saveKeyProp(next.blackLen, next.width, next.whiteH);
    playLiveProp = null;
    playAdjusting = false;
    syncKeyPropSliders();
    if (document.body.classList.contains("mode-play")) apply2dKeyProps();
  }
  function defaultKeyPropSlot(land, prev) {
    prev = prev || {};
    return {
      blackLen: PLAY3D_BLACK_LEN_DEF,
      width: clampKeyWidth(prev.width),
      whiteH: playWhiteHCap(land)
    };
  }
  function resetKeyPropsAllOrientations() {
    try {
      var all = JSON.parse(localStorage.getItem(KEY_PROP_STORE_KEY) || "{}");
      all.port = defaultKeyPropSlot(false, all.port);
      all.land = defaultKeyPropSlot(true, all.land);
      localStorage.setItem(KEY_PROP_STORE_KEY, JSON.stringify(all));
    } catch (e) {}
    if (keyPropRaf) { cancelAnimationFrame(keyPropRaf); keyPropRaf = 0; }
    playLiveProp = null;
    playAdjusting = false;
    syncKeyPropSliders();
    if (document.body.classList.contains("mode-play")) apply2dKeyProps();
  }
  function atSongStart() {
    return !play.playing && play.step === 0 && play.beat <= -effectiveLeadInBeats();
  }

  function syncHighwayUI() {
    var h = document.getElementById("play-highway-len"), ho = document.getElementById("play-highway-len-out");
    var l = document.getElementById("play-lead-in"), lo = document.getElementById("play-lead-in-out");
    var hr = unitRange("horizon"), lr = unitRange("lead");
    if (h) { h.min = String(hr[0]); h.max = String(hr[1]); h.value = String(highwayBeats); h.setAttribute("aria-valuetext", unitText(highwayBeats)); }
    if (ho) ho.textContent = unitText(highwayBeats);
    if (l) { l.min = String(lr[0]); l.max = String(lr[1]); l.value = String(leadInBeats); l.setAttribute("aria-valuetext", unitText(leadInBeats)); }
    if (lo) lo.textContent = unitText(leadInBeats);
    Array.prototype.forEach.call(document.querySelectorAll('#play-unit input[name="play-unit"]'), function (r) {
      r.checked = r.value === highwayUnit;
    });
  }

  function setHighwayBeats(v, save) {
    highwayBeats = clampUnit(v, "horizon", LOOKAHEAD_BEATS);
    if (save !== false) saveHighwayPref();
    syncHighwayUI();
    drawHighway();
    return highwayBeats;
  }

  function setLeadInBeats(v, save) {
    var atStart = atSongStart();
    leadInBeats = clampUnit(v, "lead", LEAD_IN_BEATS);
    if (atStart) play.beat = -effectiveLeadInBeats();
    if (save !== false) saveHighwayPref();
    syncHighwayUI();
    updatePlayChrome();
    drawHighway();
    return leadInBeats;
  }

  function resetDisplayAll() {
    setFountainMode("off", false);
    setFountainSlider("height", 100, false);
    setFountainSlider("spread", 100, false);
    setFountainSlider("density", 100, false);
    setFountainStyle("sparks", false);
    setFountainEmoji(FOUNTAIN_EMOJI_DEFAULT, false);
    saveFountain();
    setPlayKeysPref(playKeysDefault());
    setColor(COLOR_DEFAULT, true);
    setFill("plain", true);
    resetKeyPropsAllOrientations();
    var atStart = atSongStart();
    highwayUnit = DEFAULT_HIGHWAY_UNIT;
    setHighwayBeats(DEFAULT_HIGHWAY_MEASURES, false);
    setLeadInBeats(DEFAULT_LEAD_IN_MEASURES, false);
    if (atStart) play.beat = -effectiveLeadInBeats();
    saveHighwayPref();
    syncHighwayUI();
    updatePlayChrome();
    drawHighway();
  }

  function setHighwayUnit(unit) {
    unit = unit === "measures" ? "measures" : "beats";
    if (unit === highwayUnit) { syncHighwayUI(); return; }
    var atStart = atSongStart();
    var bpb = songBeatsPerBar();
    if (unit === "measures") {
      highwayBeats = Math.max(1, Math.min(4, Math.round(highwayBeats / bpb)));
      leadInBeats = Math.max(1, Math.min(4, Math.round(leadInBeats / bpb)));
    } else {
      highwayBeats = Math.max(2, Math.min(16, Math.round(highwayBeats * bpb)));
      leadInBeats = Math.max(1, Math.min(16, Math.round(leadInBeats * bpb)));
    }
    highwayUnit = unit;
    if (atStart) play.beat = -effectiveLeadInBeats();
    saveHighwayPref();
    syncHighwayUI();
    updatePlayChrome();
    drawHighway();
  }
  var blackLenEl = document.getElementById("play-black-len");
  var whiteHEl = document.getElementById("play-white-h");
  var keyPropReset = document.getElementById("play-key-prop-reset");
  if (blackLenEl) {
    blackLenEl.setAttribute("aria-label", "Black Key Length");
    blackLenEl.addEventListener("input", onKeyPropInput);
    blackLenEl.addEventListener("change", onKeyPropChange);
  }
  if (whiteHEl) {
    whiteHEl.setAttribute("aria-label", "White Key Length");
    whiteHEl.addEventListener("input", onKeyPropInput);
    whiteHEl.addEventListener("change", onKeyPropChange);
  }

  var COLOR_DEFAULT = { h: 32, s: 60, b: 88 };
  var colorRaf = 0;
  var HSB_SLIDERS = [
    { id: "play-hue", key: "h", unit: "°" },
    { id: "play-sat", key: "s", unit: "%" },
    { id: "play-bright", key: "b", unit: "%" }
  ];
  function colorApi() { return window.__apColor || null; }
  function currentHsb() {
    var api = colorApi();
    return api ? api.current() : { h: COLOR_DEFAULT.h, s: COLOR_DEFAULT.s, b: COLOR_DEFAULT.b };
  }
  function hsbFromSliders() {
    var c = currentHsb(), i, el;
    for (i = 0; i < HSB_SLIDERS.length; i++) {
      el = document.getElementById(HSB_SLIDERS[i].id);
      if (el) c[HSB_SLIDERS[i].key] = +el.value;
    }
    return c;
  }
  function syncColorUI() {
    var c = currentHsb(), i, s, el, out, text;
    for (i = 0; i < HSB_SLIDERS.length; i++) {
      s = HSB_SLIDERS[i];
      el = document.getElementById(s.id);
      out = document.getElementById(s.id + "-out");
      text = c[s.key] + s.unit;
      if (el) {
        el.value = String(c[s.key]);
        el.setAttribute("aria-valuetext", text);
      }
      if (out) out.textContent = text;
    }
  }
  function applyColorLive() {
    colorRaf = 0;
    if (!colorApi()) return;
    colorApi().apply(hsbFromSliders(), true);
    syncColorUI();
    drawHighway();
  }
  function onColorInput() {
    if (colorRaf) return;
    colorRaf = requestAnimationFrame(applyColorLive);
  }
  function onColorChange() {
    if (colorRaf) { cancelAnimationFrame(colorRaf); colorRaf = 0; }
    applyColorLive();
  }
  /* value: { h, s, b }, or an old preset name such as "blue". */
  function setColor(value, save) {
    if (!colorApi()) return currentHsb();
    colorApi().apply(value == null ? COLOR_DEFAULT : value, save !== false);
    syncColorUI();
    drawHighway();
    return currentHsb();
  }
  HSB_SLIDERS.forEach(function (s) {
    var el = document.getElementById(s.id);
    if (!el) return;
    el.addEventListener("input", onColorInput);
    el.addEventListener("change", onColorChange);
  });
  syncColorUI();
  /* Plain | Tinted: fill inside the colored outline of active pill toggles. */
  function currentFill() {
    var api = colorApi();
    return api && api.fill ? api.fill() : "plain";
  }
  function syncFillUI() {
    var f = currentFill();
    Array.prototype.forEach.call(document.querySelectorAll('#play-pill-fill input[name="play-pill-fill"]'), function (r) {
      r.checked = r.value === f;
    });
  }
  function setFill(value, save) {
    if (colorApi() && colorApi().applyFill) colorApi().applyFill(value, save !== false);
    syncFillUI();
    return currentFill();
  }
  Array.prototype.forEach.call(document.querySelectorAll('#play-pill-fill input[name="play-pill-fill"]'), function (r) {
    r.addEventListener("change", function () { if (r.checked) setFill(r.value, true); });
  });
  syncFillUI();
  if (keyPropReset) {
    keyPropReset.addEventListener("click", resetKeyPropsForOrientation);
  }
  var displayResetAll = document.getElementById("play-display-reset-all");
  if (displayResetAll) displayResetAll.addEventListener("click", resetDisplayAll);
  // Display: Theme | Keyboard | Notes only switch which Display sections show; Reset All stays below all three.
  (function bindDisplayTabs() {
    var row = document.getElementById("play-display-tab-row");
    if (!row) return;
    var tabs = Array.prototype.slice.call(row.querySelectorAll('[role="tab"]'));
    function setDisplayTab(name) {
      tabs.forEach(function (t) {
        var on = t.getAttribute("data-display-tab") === name;
        t.setAttribute("aria-selected", on ? "true" : "false");
        t.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      });
    }
    row.addEventListener("click", function (e) {
      var tab = e.target && e.target.closest && e.target.closest('[role="tab"]');
      if (tab && row.contains(tab)) setDisplayTab(tab.getAttribute("data-display-tab"));
    });
    row.addEventListener("keydown", function (e) {
      var idx = tabs.indexOf(document.activeElement), dir = 0;
      if (idx < 0) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") dir = 1;
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") dir = -1;
      else if (e.key === "Home") idx = 0;
      else if (e.key === "End") idx = tabs.length - 1;
      else return;
      e.preventDefault();
      if (dir) idx = (idx + dir + tabs.length) % tabs.length;
      setDisplayTab(tabs[idx].getAttribute("data-display-tab"));
      focusEl(tabs[idx]);
    });
  })();
  (function bindHighwaySliders() {
    var h = document.getElementById("play-highway-len"), l = document.getElementById("play-lead-in");
    if (h) h.addEventListener("input", function () { setHighwayBeats(h.value); });
    if (l) l.addEventListener("input", function () { setLeadInBeats(l.value); });
    Array.prototype.forEach.call(document.querySelectorAll('#play-unit input[name="play-unit"]'), function (r) {
      r.addEventListener("change", function () { if (r.checked) setHighwayUnit(r.value); });
    });
    syncHighwayUI();
  })();
  syncKeyPropSliders();
  pe.tempo.addEventListener("input", function () {
    if (beatsActive()) { setBeatBpm(pe.tempo.value, false); return; }
    play.rate = parseInt(pe.tempo.value, 10) / 100;
    pe.tempoOut.textContent = pe.tempo.value + "%";
  });
  pe.tempo.addEventListener("change", function () { if (beatsActive()) saveBeatPrefs(); });
  document.addEventListener("keydown", function (e) {
    if (!document.body.classList.contains("mode-play")) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (play.playing) pausePlay();
      else if (pe.sheet && pe.sheet.hidden) setPlaySheet(true);
      else if (sheetTab !== "menu" && !arcadeBack()) showPlayMenu();
      return;
    }
  });
  if (typeof ResizeObserver !== "undefined") {
    var highwayArea = pe.canvas && pe.canvas.parentElement ? pe.canvas.parentElement : pe.canvas;
    new ResizeObserver(function () { drawHighway(); }).observe(highwayArea);
  }
  els.kbScroll.addEventListener("scroll", function () { if (!play.playing) drawHighway(); });
  try {
    localStorage.removeItem(SHEET_TAB_STORE_KEY);
    localStorage.removeItem("aplus.playsheet.tab.v1");
  } catch (e) {}
  try { setMode("play", false); } catch (e) {}

  /* ---------- test hook ---------- */


  /* ---------- Key Fountain (Display > Theme > Effects): Off | On Press | On Hits ---------- */

  var FOUNTAIN_STORE_KEY = "aplus.fountain.v1";
  var FOUNTAIN_MAX = 280;
  var FOUNTAIN_RATE = 32;           // sparks per second streamed while a key stays held
  var fountainHeld = {};           // note -> { acc: spawn accumulator, at: press time (ms) }, for keys still held or pedal-sustained
  var FOUNTAIN_FLOOR = 0.03;        // a decaying tone or sample quieter than this no longer streams
  var FOUNTAIN_EMOJI_DEFAULT = "🎵✨🔥💖";
  var FOUNTAIN_NOTES = ["♪", "♫", "♬"];
  // Stored as JSON {mode, height, spread, density, style, emoji}; older saves are the plain mode string "off" | "press" | "hits".
  var fountainSaved = (function () {
    var out = { mode: "off", height: 100, spread: 100, density: 100, style: "sparks", emoji: FOUNTAIN_EMOJI_DEFAULT }, v;
    try { v = localStorage.getItem(FOUNTAIN_STORE_KEY); } catch (e) { v = null; }
    if (v && v.charAt(0) === "{") { try { v = JSON.parse(v); out.height = fountainPct(v.height); out.spread = fountainPct(v.spread, 0); out.density = fountainPct(v.density);
      if (v.style === "notes" || v.style === "emoji") out.style = v.style;
      if (typeof v.emoji === "string") out.emoji = v.emoji.slice(0, 64);
      v = v.mode; } catch (e) { v = null; } }
    out.mode = v === "press" || v === "hits" ? v : "off";
    return out;
  })();
  var fountainMode = fountainSaved.mode;
  var fountainHeight = fountainSaved.height;    // percent, 25-200
  var fountainSpread = fountainSaved.spread;    // percent, 0-200 (0 = straight up the key lane)
  var fountainDensity = fountainSaved.density;  // percent, 25-200
  var fountainStyle = fountainSaved.style;      // "sparks" | "notes" | "emoji"
  var fountainEmoji = clipFountainEmoji(normalizeFountainEmojiText(fountainSaved.emoji)); // text of the Emoji box, text-default emoji in emoji style
  var fountainGlyphs = parseFountainEmoji(fountainEmoji);
  var fountainSprites = new Map();              // stamp cache: glyph | accent | dpr -> offscreen canvas

  function fountainClusters(str) {
    if (typeof Intl !== "undefined" && Intl.Segmenter) return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(str), function (x) { return x.segment; });
    return Array.from(str);
  }

  // Text-default emoji typed without U+FE0F (❤ ♥ ☀ …, common from phone keyboards) get it, so they show in color, not as a white text glyph.
  // A cluster that already has VS15 (U+FE0E) or VS16 is left as typed.
  function fountainEmojiCluster(g) {
    var first = String.fromCodePoint(g.codePointAt(0));
    if (/[\uFE0E\uFE0F]/.test(g) || !/^\p{Extended_Pictographic}$/u.test(first) || /^\p{Emoji_Presentation}$/u.test(first)) return g;
    return first + "\uFE0F" + g.slice(first.length);
  }

  // The Emoji box text with every cluster normalized, spaces kept.
  function normalizeFountainEmojiText(text) {
    return fountainClusters(String(text == null ? "" : text)).map(fountainEmojiCluster).join("");
  }

  // At most 64 UTF-16 units, cut only between clusters (never inside a surrogate pair or before a cluster's U+FE0F).
  function clipFountainEmoji(text) {
    var out = "", list = fountainClusters(text), i;
    for (i = 0; i < list.length && out.length + list[i].length <= 64; i++) out += list[i];
    return out;
  }

  // Where caret position pos in the raw text lands in its normalized form.
  function fountainEmojiCaret(raw, pos) {
    var list = fountainClusters(raw), oi = 0, ni = 0, i, g, n;
    for (i = 0; i < list.length; i++) {
      g = list[i]; n = fountainEmojiCluster(g);
      if (pos <= oi + g.length) return Math.min(ni + (pos - oi) + (n.length - g.length && pos - oi >= String.fromCodePoint(g.codePointAt(0)).length ? n.length - g.length : 0), 64);
      oi += g.length; ni += n.length;
    }
    return Math.min(ni, 64);
  }

  // Split the Emoji box into grapheme clusters (so ZWJ / skin-tone / flag sequences stay whole), drop spaces.
  function parseFountainEmoji(text) {
    var str = String(text || ""), list;
    if (typeof Intl !== "undefined" && Intl.Segmenter) list = Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(str), function (x) { return x.segment; });
    else list = Array.from(str);
    list = list.filter(function (g) { return !/^\s*$/.test(g); });
    list = list.map(fountainEmojiCluster);
    return list.length ? list : ["🎵", "✨", "🔥", "💖"];
  }

  function fountainPct(v, min) {
    v = Math.round(+v / 5) * 5;
    return isFinite(v) ? Math.max(min == null ? 25 : min, Math.min(200, v)) : 100;
  }

  function saveFountain() {
    try { localStorage.setItem(FOUNTAIN_STORE_KEY, JSON.stringify({ mode: fountainMode, height: fountainHeight, spread: fountainSpread, density: fountainDensity, style: fountainStyle, emoji: fountainEmoji })); } catch (e) {}
  }
  var fountainParts = [];
  var fountainRaf = 0;
  var fountainLast = 0;
  var fountainOrigin = null;

  function setFountainMode(mode, save) {
    fountainMode = mode === "press" || mode === "hits" ? mode : "off";
    if (save) saveFountain();
    var fx = document.getElementById("play-effects");
    if (fx) fx.classList.toggle("fountain-off", fountainMode === "off");
    Array.prototype.forEach.call(document.querySelectorAll('#play-fountain-mode input[name="play-fountain"]'), function (r) {
      r.checked = r.value === fountainMode;
    });
    if (fountainMode === "off") fountainClear();
    return fountainMode;
  }

  function bindFountainUI() {
    Array.prototype.forEach.call(document.querySelectorAll('#play-fountain-mode input[name="play-fountain"]'), function (r) {
      r.addEventListener("change", function () { if (r.checked) setFountainMode(r.value, true); });
    });
    ["height", "spread", "density"].forEach(function (k) {
      var el = document.getElementById("play-fountain-" + k);
      if (el) el.addEventListener("input", function () { setFountainSlider(k, el.value, true); });
    });
    Array.prototype.forEach.call(document.querySelectorAll('#play-fountain-style input[name="play-fountain-style"]'), function (r) {
      r.addEventListener("change", function () { if (r.checked) setFountainStyle(r.value, true); });
    });
    var emojiEl = document.getElementById("play-fountain-emoji");
    if (emojiEl) {
      emojiEl.addEventListener("input", function (e) { if (!e.isComposing) setFountainEmoji(emojiEl.value, true, true); });
      emojiEl.addEventListener("compositionend", function () { setFountainEmoji(emojiEl.value, true, true); });
    }
    setFountainMode(fountainMode, false);
    syncFountainSliders();
    syncFountainStyle();
  }

  function setFountainStyle(style, save) {
    fountainStyle = style === "notes" || style === "emoji" ? style : "sparks";
    if (save) saveFountain();
    syncFountainStyle();
    return fountainStyle;
  }

  function setFountainEmoji(text, save, keepCaret) {
    var raw = String(text == null ? "" : text), box = document.getElementById("play-fountain-emoji"), start, end;
    if (keepCaret && box) { start = box.selectionStart; end = box.selectionEnd; }
    fountainEmoji = clipFountainEmoji(normalizeFountainEmojiText(raw));
    fountainGlyphs = parseFountainEmoji(fountainEmoji);
    if (save) saveFountain();
    var el = document.getElementById("play-fountain-emoji");
    if (el && el.value !== fountainEmoji) {
      el.value = fountainEmoji;
      if (keepCaret && start != null && document.activeElement === el) {
        try { el.setSelectionRange(fountainEmojiCaret(raw, start), fountainEmojiCaret(raw, end)); } catch (e) {}
      }
    }
    return fountainEmoji;
  }

  function syncFountainStyle() {
    Array.prototype.forEach.call(document.querySelectorAll('#play-fountain-style input[name="play-fountain-style"]'), function (r) {
      r.checked = r.value === fountainStyle;
    });
    var row = document.getElementById("play-fountain-emoji-row"), el = document.getElementById("play-fountain-emoji");
    if (row) row.hidden = fountainStyle !== "emoji";
    if (el && el.value !== fountainEmoji) el.value = fountainEmoji;
  }

  function setFountainSlider(k, v, save) {
    v = fountainPct(v, k === "spread" ? 0 : 25);
    if (k === "height") fountainHeight = v; else if (k === "spread") fountainSpread = v; else fountainDensity = v;
    if (save) saveFountain();
    syncFountainSliders();
    return v;
  }

  function syncFountainSliders() {
    [["height", fountainHeight], ["spread", fountainSpread], ["density", fountainDensity]].forEach(function (kv) {
      var el = document.getElementById("play-fountain-" + kv[0]), out = document.getElementById("play-fountain-" + kv[0] + "-out");
      if (el) { el.value = kv[1]; el.setAttribute("aria-valuetext", kv[1] + "%"); }
      if (out) out.textContent = kv[1] + "%";
    });
  }

  function fountainClear() {
    fountainParts = [];
    fountainHeld = {};
    if (fountainRaf) { cancelAnimationFrame(fountainRaf); fountainRaf = 0; }
    var cv = document.getElementById("play-fountain");
    if (cv) cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
  }

  // Top-center of the key as drawn: the back edge of a 3D key, else the key element's top.
  function fountainKeyTop(note) {
    var sb = play3dActive() && play3d.screenBack && play3d.screenBack[note];
    if (sb && play3d.canvas) {
      var c = play3d.canvas.getBoundingClientRect();
      return { x: c.left + sb.x, y: c.top + sb.clientY };
    }
    var el = keyEl(note);
    if (!el) return null;
    var r = el.getBoundingClientRect();
    if (!r.width) return null;
    return { x: r.left + r.width / 2, y: r.top };
  }

  // A correct song note: in Wait for me, the same test playKey uses; in Real Time, a note of the
  // current or just-passed step (within half a beat) that the player has not already hit.
  function fountainSongHit(note) {
    if (!play.playing || beatsActive() || !play.midi || !document.body.classList.contains("mode-play")) return false;
    var s = play.steps[play.step];
    if (play.wait) return !!(s && s.notes.indexOf(note) >= 0 && !play.hit[note] && s.beat - play.beat <= EARLY_BEATS);
    var prev = play.steps[play.step - 1];
    return !!((s && s.notes.indexOf(note) >= 0 && s.beat - play.beat <= 0.5)
      || (prev && prev.notes.indexOf(note) >= 0 && play.beat - prev.beat <= 0.5));
  }

  // Velocity -> fountain height multiplier, 1.0 at a normal press or touch tap (80): 0.45 at 1, 1.35 at 127.
  function fountainVelHeightScale(vel) {
    var v = +vel;
    if (!(v >= 1)) v = TOUCH_VEL;
    if (v > 127) v = 127;
    return v <= 80 ? 0.45 + ((v - 1) / 79) * 0.55 : 1.0 + ((v - 80) / 47) * 0.35;
  }

  function fountainNoteOn(note, vel) {
    if (fountainMode === "off" || !document.body.classList.contains("mode-play")) return;
    if (fountainMode === "hits" && !fountainSongHit(note)) return;
    fountainHeld[note] = { acc: 0, at: performance.now(), vel: vel }; // vel: the stream keeps this press's height
    var burst = Math.max(3, Math.round(11 * fountainDensity / 100));
    if (fountainStyle !== "sparks") burst = Math.max(2, Math.round(burst * 0.55)); // bigger glyphs: fewer of them
    spawnFountain(note, burst);
    fountainStart();
  }

  // Key released (every source up): stop spawning; the sparks already out finish their arc.
  function fountainRelease(note) { delete fountainHeld[note]; }

  function fountainStopHeld() {
    var held = Object.keys(fountainHeld);
    fountainHeld = {};
    if (held.length && !fountainParts.length && fountainRaf) { cancelAnimationFrame(fountainRaf); fountainRaf = 0; }
  }

  function fountainStart() {
    if (!fountainRaf) { fountainLast = performance.now(); fountainRaf = requestAnimationFrame(fountainFrame); }
  }

  function spawnFountain(note, n) {
    var o = fountainKeyTop(note);
    if (!o) return;
    fountainOrigin = { note: note, x: o.x, y: o.y };
    var i, up, side, h = fountainHeld[note];
    var hScale = (fountainHeight / 100) * fountainVelHeightScale(h && h.vel); // Height slider x this press's velocity
    var wScale = fountainSpread / 100; // Spread slider: 0 = straight up, 1 = as before, 2 = twice as wide
    for (i = 0; i < n; i++) {
      up = (120 + Math.random() * 320) * Math.sqrt(hScale); // px/s upward: peaks about 70-150px above the key at 100% Height (peak scales with Height)
      side = (Math.random() - 0.5) * 2;
      fountainParts.push({ x: o.x + side * 2 * wScale, y: o.y - 1, vx: side * (18 + Math.random() * 40) * wScale, vy: -up,
        r: 1.8 + Math.random() * 1.8, age: 0, life: (0.55 + Math.random() * 0.15) * (0.85 + 0.15 * hScale), white: Math.random() < 0.35 });
      if (fountainStyle !== "sparks") {
        var glyphs = fountainStyle === "notes" ? FOUNTAIN_NOTES : fountainGlyphs, last = fountainParts[fountainParts.length - 1];
        last.glyph = glyphs[Math.floor(Math.random() * glyphs.length)];
        last.style = fountainStyle;
        last.size = 19 + Math.random() * 6;
        last.rot = (Math.random() - 0.5) * 0.6;
        last.vrot = (Math.random() - 0.5) * 3;
      }
    }
    var cap = Math.round(FOUNTAIN_MAX * Math.max(1, fountainDensity / 100));
    if (fountainParts.length > cap) fountainParts.splice(0, fountainParts.length - cap);
  }

  // How loud the selected sound still is age seconds after a note starts, 0..1 (1 = keeps sounding).
  // Follows the selected tone or sample even while sound is off, so the fountain matches the chosen sound.
  function fountainLevel(note, age) {
    var pcm = sampleState.pcm, def, pts, env, i, t0, l0, t1, l1, dur, tail;
    if (audio.voice === SAMPLE_VOICE_ID && pcm && pcm.channels && pcm.channels.length && pcm.channels[0].length) {
      // Samples play once; higher notes play faster and finish sooner.
      dur = (pcm.duration || pcm.channels[0].length / pcm.sampleRate) / samplePlaybackRate(note);
      tail = Math.min(0.08, dur / 4);
      return age >= dur ? 0 : age > dur - tail ? (dur - age) / tail : 1;
    }
    def = voicePreset(audio.voice); // Sample selected but none loaded plays the default tone
    if (!def || def.sustain) return 1;
    env = def.env || {};
    pts = env.points || [];
    if (age <= (env.attack || 0) || !pts.length) return 1;
    // Same envelope as startVoiceOn: exponential ramps through [level, time] points, level 0 meaning silence.
    t0 = env.attack || 0;
    l0 = 1;
    for (i = 0; i < pts.length; i++) {
      t1 = pts[i][1];
      l1 = pts[i][0] === 0 ? 0.0001 : Math.max(0.0001, pts[i][0]);
      if (age < t1) return t1 > t0 ? l0 * Math.pow(l1 / l0, (age - t0) / (t1 - t0)) : l1;
      t0 = t1;
      l0 = l1;
    }
    return 0;
  }

  // While a key stays held (or pedal-sustained), stream sparks from its current top center at FOUNTAIN_RATE per second,
  // thinning out as the selected tone decays or sample plays out, and stopping once that sound has faded.
  function fountainStream(dt, now) {
    var notes = Object.keys(fountainHeld), i, h, note, level;
    for (i = 0; i < notes.length; i++) {
      note = notes[i];
      h = fountainHeld[note];
      level = fountainLevel(+note, (now - h.at) / 1000);
      if (level <= FOUNTAIN_FLOOR) { delete fountainHeld[note]; continue; }
      h.acc += dt * FOUNTAIN_RATE * level * (fountainStyle === "sparks" ? 1 : 0.55) * fountainDensity / 100;
      while (h.acc >= 1) { h.acc -= 1; spawnFountain(+note, 1); }
    }
  }

  var FOUNTAIN_GLYPH_PX = 24; // logical size a glyph stamp is drawn at before per-particle scaling

  // Offscreen stamp of one glyph (cached, max 64): notes, letters and plain symbols in the theme accent with a soft dark halo, color emoji in color.
  function fountainSprite(glyph, style, accent, dpr) {
    var key = style + "|" + glyph + "|" + accent + "|" + dpr, hit = fountainSprites.get(key);
    if (hit) return hit;
    var pad = 6, side = Math.ceil((FOUNTAIN_GLYPH_PX + pad * 2) * dpr), c = document.createElement("canvas");
    c.width = side; c.height = side;
    var g = c.getContext("2d");
    g.scale(dpr, dpr);
    g.textAlign = "center";
    g.textBaseline = "middle";
    var mid = side / dpr / 2;
    if (style === "notes") {
      g.font = FOUNTAIN_GLYPH_PX + 'px "Segoe UI Symbol", "Noto Sans Symbols 2", "DejaVu Sans", sans-serif';
      g.shadowColor = "rgba(0, 0, 0, 0.7)";
      g.shadowBlur = 4;
      g.fillStyle = accent;
      g.fillText(glyph, mid, mid);
      g.fillText(glyph, mid, mid);
    } else {
      g.font = FOUNTAIN_GLYPH_PX + 'px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
      g.shadowColor = "rgba(0, 0, 0, 0.7)";
      g.shadowBlur = 4;
      g.fillStyle = accent; // letters and plain symbols take the accent; color emoji keep their own colors
      g.fillText(glyph, mid, mid);
      g.fillText(glyph, mid, mid);
    }
    if (fountainSprites.size >= 64) fountainSprites.delete(fountainSprites.keys().next().value);
    fountainSprites.set(key, c);
    return c;
  }

  function fountainFrame(now) {
    fountainRaf = 0;
    var cv = document.getElementById("play-fountain");
    if (!cv) { fountainParts = []; fountainHeld = {}; return; }
    var dt = Math.min(0.05, (now - fountainLast) / 1000);
    fountainStream(dt, now);
    fountainLast = now;
    var dpr = window.devicePixelRatio || 1;
    var w = Math.round(window.innerWidth * dpr), h = Math.round(window.innerHeight * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    var g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, window.innerWidth, window.innerHeight);
    var accent = cssThemeRgb("--accent");
    var core = "rgb(" + Math.round(accent.r + (255 - accent.r) * 0.6) + ", " + Math.round(accent.g + (255 - accent.g) * 0.6) + ", " + Math.round(accent.b + (255 - accent.b) * 0.6) + ")";
    var base = "rgb(" + accent.r + ", " + accent.g + ", " + accent.b + ")";
    var keep = [], i, q, k;
    for (i = 0; i < fountainParts.length; i++) {
      q = fountainParts[i];
      q.age += dt;
      if (q.age >= q.life) continue;
      q.vy += 640 * dt;
      q.x += q.vx * dt;
      q.y += q.vy * dt;
      keep.push(q);
      k = 1 - q.age / q.life;
      if (q.glyph) {
        q.rot += q.vrot * dt;
        var sp = fountainSprite(q.glyph, q.style, base, dpr);
        var grow = Math.min(1, q.age / 0.12), sc = (0.5 + 0.5 * grow) * (0.8 + 0.2 * k) * q.size / FOUNTAIN_GLYPH_PX;
        g.globalAlpha = Math.min(1, k * 1.6);
        g.save();
        g.translate(q.x, q.y);
        g.rotate(q.rot);
        g.drawImage(sp, -sp.width / dpr / 2 * sc, -sp.height / dpr / 2 * sc, sp.width / dpr * sc, sp.height / dpr * sc);
        g.restore();
        continue;
      }
      g.globalAlpha = Math.min(1, k * 1.4);
      g.fillStyle = q.white ? core : base;
      g.shadowColor = base;
      g.shadowBlur = 6;
      g.beginPath();
      g.arc(q.x, q.y, Math.max(0.4, q.r * (0.4 + 0.6 * k)), 0, Math.PI * 2);
      g.fill();
    }
    g.shadowBlur = 0;
    g.globalAlpha = 1;
    fountainParts = keep;
    if (fountainParts.length || Object.keys(fountainHeld).length) fountainRaf = requestAnimationFrame(fountainFrame);
    else g.clearRect(0, 0, window.innerWidth, window.innerHeight);
  }

  window.__pfTest = {
    fountain: {
      mode: function () { return fountainMode; },
      activeCount: function () { return fountainParts.length; },
      running: function () { return !!fountainRaf; },
      heldCount: function () { return Object.keys(fountainHeld).length; },
      level: function (note, age) { return fountainLevel(note, age); },
      origin: function () { return fountainOrigin; },
      height: function () { return fountainHeight; },
      velScale: function (vel) { return fountainVelHeightScale(vel); },
      spread: function () { return fountainSpread; },
      parts: function () { return fountainParts.map(function (q) { return { x: q.x, y: q.y, vx: q.vx, vy: q.vy }; }); },
      density: function () { return fountainDensity; },
      style: function () { return fountainStyle; },
      emoji: function () { return fountainEmoji; },
      glyphs: function () { return (fountainStyle === "notes" ? FOUNTAIN_NOTES : fountainStyle === "emoji" ? fountainGlyphs : []).slice(); }
    },
    event: function (text) { logEvent(text); },
    feed: function (bytes, timeStamp) {
      var arr = Array.prototype.slice.call(bytes);
      var stamp = (typeof timeStamp === "number") ? timeStamp : performance.now();
      handleBytes(arr, stamp, "midi");
    },
    getState: function () {
      var held = {};
      for (var k in state.held) if (state.held.hasOwnProperty(k)) {
        held[k] = { vel: state.held[k].vel, sources: Object.keys(state.held[k].sources) };
      }
      return {
        held: held,
        heldCount: countHeld(),
        last: state.last,
        seenLow: state.seenLow,
        seenHigh: state.seenHigh,
        sustainOn: state.sustainOn,
        sustained: Object.keys(state.sustained).map(Number),
        visibleLow: state.visibleLow,
        visibleHigh: state.visibleHigh,
        logLength: state.log.length,
        log: state.log.slice(),
        latencySamples: state.latency.length,
        midiSupported: midiSupported(),
        secureContext: isSecure(),
        keyProportions: keyProportions(activeKeyboard()),
        autoDetectScheduled: !!autoDetectTimer,
        autoDetectCycles: autoDetectCycles,
        soundOn: audio.enabled,
        soundVolume: audio.volume,
        soundVoices: Object.keys(audio.voices).length
      };
    },
    syncPlayMidi: syncPlayMidi,
    autoDetect: function (opts) {
      if (!opts) {
        return {
          enabled: autoDetectEnabled,
          enumerateMs: AUTO_ENUMERATE_MS,
          refreshEvery: AUTO_REFRESH_EVERY,
          cycles: autoDetectCycles,
          scheduled: !!autoDetectTimer
        };
      }
      if (typeof opts.enabled === "boolean") autoDetectEnabled = opts.enabled;
      if (typeof opts.enumerateMs === "number" && opts.enumerateMs > 0) {
        AUTO_ENUMERATE_MS = opts.enumerateMs;
      }
      if (typeof opts.refreshEvery === "number" && opts.refreshEvery > 0) {
        AUTO_REFRESH_EVERY = opts.refreshEvery;
      }
      if (autoDetectEnabled) scheduleAutoDetect();
      else stopAutoDetect();
      return window.__pfTest.autoDetect();
    },
    previewProfile: function (id) {
      previewProfile = id || null;
      buildKeyboard();
    },
    color: {
      hsb: function () { return currentHsb(); },
      set: function (value, save) { return setColor(value, save); },
      accent: function (hsb) { return colorApi() ? colorApi().accent(hsb) : ""; },
      presets: function () { return colorApi() ? colorApi().PRESETS.slice() : []; },
      defaults: function () { return { h: COLOR_DEFAULT.h, s: COLOR_DEFAULT.s, b: COLOR_DEFAULT.b, bMin: 45, bMax: 100 }; },
      fill: function () { return currentFill(); },
      setFill: function (value, save) { return setFill(value, save); }
    },
    sound: {
      enabled: function () { return audio.enabled; },
      volume: function () { return audio.volume; },
      voice: function () { return audio.voice; },
      setVoice: function (id) { return setVoice(id); },
      voicePreset: function (id) { return voicePreset(id); },
      defaults: function () { return { voice: DEFAULT_VOICE, ids: VOICE_IDS.slice() }; },
      mixNorm: function (note, profileId, voiceId) { return mixNorm(note, soundProfile(profileId), voicePreset(voiceId)); },
      voices: function () { return Object.keys(audio.voices).length; },
      supported: function () { return audio.supported; },
      setEnabled: function (on) { setSoundEnabled(!!on); },
      setVolume: function (v) { setSoundVolume(v); },
      analyze: function (id) { return analyzeSoundProfile(id); },
      ready: function () {
        if (soundDataReady) return Promise.resolve();
        return (soundDataWait || Promise.reject(new Error(soundLoadError || "sound.json not requested"))).then(function () {
          if (!soundDataReady) throw new Error(soundLoadError || "sound.json failed");
        });
      },
      loaded: function () { return soundDataReady; },
      loadError: function () { return soundLoadError; },
      data: function () { return window.__apSoundData || null; },
      profiles: function () { return JSON.parse(JSON.stringify(SOUND_PROFILES)); },
      drums: function () {
        return { busGain: BEAT_BUS_GAIN, levels: JSON.parse(JSON.stringify(BEAT_LEVEL)), voices: BEAT_VOICES.slice(), hits: JSON.parse(JSON.stringify(DRUM_HITS)), env: JSON.parse(JSON.stringify(DRUM_ENV)), noiseSeed: DRUM_NOISE_SEED };
      },
      native: function () { return { caps: nativeCaps, piano: nativePiano(), beat: beats.native, taps: Object.keys(nativeTaps).map(Number) }; },
      sample: {
        trimBounds: function (samples, sr, opts) { return trimSampleBounds(samples, sr, opts); },
        decodePcm16: function (b64) { return Array.prototype.slice.call(decodePcm16Base64(b64)); },
        playbackRate: function (note) { return samplePlaybackRate(note); },
        state: function () {
          return {
            hasSample: !!(sampleState.pcm && sampleState.pcm.duration > 0),
            duration: sampleState.pcm ? sampleState.pcm.duration : 0,
            status: sampleState.status,
            recording: !!sampleRec.recording
          };
        },
        loadPcm: function (channels, sr) {
          var chs = channels.map(function (c) { return c instanceof Float32Array ? c : new Float32Array(c); });
          var rec = { channels: chs, sampleRate: sr, duration: chs[0].length / sr };
          return applySamplePcm(rec);
        },
        clear: function () { clearDraft(); return Promise.resolve(); },
        save: function (name) { return saveDraft(name); },
        select: function (id) { selectSavedSample(id); },
        remove: function () { return deleteActiveSample(); },
        nextName: function () { return nextSampleName(sampleLib.list); },
        library: function () {
          return {
            saved: sampleLib.list.map(function (s) { return { id: s.id, name: s.name, duration: s.duration }; }),
            draft: !!sampleLib.draft,
            draftActive: !!sampleLib.draftActive,
            activeId: sampleLib.activeId,
            loaded: sampleLib.loaded
          };
        }
      },
      renderVoice: function (voiceId, profileId, notes, vel, dur) {
        if (!soundDataReady) return Promise.reject(new Error(soundLoadError || "sound.json not loaded"));
        var prof = soundProfile(profileId), sr = 44100;
        dur = dur || 1.2; notes = notes || [60]; vel = vel == null ? 100 : vel;
        var ctx = new OfflineAudioContext(1, Math.ceil(sr * dur), sr);
        var chain = buildMasterChain(ctx, prof, ctx.destination, audio.volume);
        notes.forEach(function (n) { startVoiceOn(ctx, chain.input, n, vel, 0.02, prof, false, voiceId); });
        return ctx.startRendering().then(hashAudioBuffer);
      }
    },
    simon: {
      running: function () { return !!(simon && simon.on); },
      phase: function () { return simon.phase; },
      sequence: function () { return simon.seq.slice(); },
      step: function () { return simon.step; },
      round: function () { return simon.round; },
      best: function () { return simonBest; },
      pool: function () { return simonPool(); },
      settings: function () { return { hands: simonSet.hands, range: simonSet.range, key: simonSet.key, show: simonSet.show, tempo: simonSet.tempo, miss: simonSet.miss }; },
      start: function () { simonStart(); },
      stop: function () { simonStop(false); }
    },
    mic: {
      active: function () { return !!mic.on; },
      volume: function () { return micVolume; },
      status: function () { var st = document.getElementById("play-mic-status"); return st ? st.textContent : ""; },
      error: function () { return mic.error; },
      setEnabled: function (on) { micSetEnabled(!!on); },
      setVolume: function (v) { micSetVolume(v); }
    },
    ntn: {
      running: function () { return !!(ntn && ntn.on); },
      target: function () { return ntn.target; },
      score: function () { return ntn.score; },
      streak: function () { return ntn.streak; },
      best: function () { return ntnBest; },
      locked: function () { return ntn.lock; },
      plays: function () { return ntn.plays; },
      feedback: function () { var f = gameEl("play-ntn-feedback"); return f ? f.textContent.trim() : ""; },
      settings: function () { return { keys: ntnSet.keys, octave: ntnSet.octave, hints: ntnSet.hints, guesses: ntnSet.guesses }; },
      start: function () { ntnStart(); },
      stop: function () { ntnStop(false); },
      replay: function () { ntnReplay(); }
    },
    game: {
      running: function () { return game.on && !game.over; },
      over: function () { return game.over; },
      score: function () { return game.score; },
      combo: function () { return game.combo; },
      shields: function () { return game.shields; },
      pace: function () { return +game.pace.toFixed(2); },
      best: function () { return gameBest; },
      floor: function () { gameLanes(); return game.floor; },
      lanes: function () { return gameLanes(); },
      baddies: function () { var lanes = gameLanes(); return game.baddies.map(function (b) { var l = gameLane(b.note, lanes); return { note: b.note, name: noteName(b.note), x: l ? l.x : null, y: b.y }; }); },
      shots: function () { var lanes = gameLanes(); return game.shots.map(function (s) { var l = gameLane(s.note, lanes); return { note: s.note, x: l ? l.x : null, y: s.y }; }); },
      parts: function () { return game.parts.length; },
      settings: function () { return { key: gameSet.key, labels: gameSet.labels, startPace: gameSet.startPace, shields: gameSet.shields }; },
      start: function () { gameStart(); },
      stop: function () { gameStop(false); }
    },
    play: {
      state: function () {
        return { song: play.song && play.song.id, rung: play.rung, steps: play.steps.length, step: play.step,
          beat: play.beat, playing: play.playing, wait: play.wait, drawn: play.drawn, next: nextNotes(),
          stepNotes: play.steps.map(function (s) { return s.notes; }),
          lit: Array.prototype.map.call(els.keyboard.querySelectorAll(".key.next"), function (k) { return +k.dataset.note; }),
          rangeLow: play.rangeLow, rangeHigh: play.rangeHigh,
          farScale: FAR_SCALE, tilt: playTiltDeg,
          sheetOpen: !!(pe.sheet && !pe.sheet.hidden), sheetTab: sheetTab };
      },
      sheetTab: function (id) {
        if (id === "menu" || id === "") showPlayMenu();
        else if (id) openPlayPanel(id);
        return sheetTab;
      },
      showMenu: function () { showPlayMenu(); return sheetTab; },
      setSheet: function (open, fromTest) { setPlaySheet(!!open, fromTest); return !!(pe.sheet && !pe.sheet.hidden); },
      selectSong: function (id) { return selectSong(id); },
      beats: {
        table: function () { return JSON.parse(JSON.stringify(BEATS)); },
        limits: function () { return { min: BEAT_BPM_MIN, max: BEAT_BPM_MAX, tickMs: BEAT_TICK_MS, ahead: BEAT_AHEAD }; },
        clamp: function (v) { return beatClampBpm(v); },
        stepSeconds: function (id, bpm) { return beatStepSeconds(beatById(id), bpm); },
        stepsPerBar: function (id) { return beatStepsPerBar(beatById(id)); },
        hits: function (id, step) { return beatHits(beatById(id), step); },
        // Runs the scheduler against a fake clock; bpmAt(time) gives the tempo in force when each step is queued.
        simulate: function (id, seconds, bpmAt) {
          var b = beatById(id), st = { step: 0, time: 0 }, out = [], t = 0;
          while (t < seconds) {
            beatAdvance(st, t + BEAT_AHEAD, b, bpmAt(t), function (step, time) { out.push({ step: step, time: time }); });
            t += BEAT_TICK_MS / 1000;
          }
          return out;
        },
        state: function () { return { mode: beats.mode, id: beats.id, bpm: beatBpmFor(beats.id), playing: beats.playing, saved: localStorage.getItem(BEAT_STORE_KEY) }; },
        setMode: function (m) { setLibMode(m); },
        select: function (id) { selectBeat(id); },
        start: function () { beatStart(); },
        stop: function () { beatStop(); },
        // Renders `bars` bars (plus an optional piano chord) offline through the real master chain; returns the loudness.
        render: function (id, bars, chord, bpm, profileId) {
          var b = beatById(id), prof = soundProfile(profileId), sr = 44100;
          var secs = bars * b.bar * 60 / (bpm || b.bpm);
          var ctx = new OfflineAudioContext(1, Math.ceil(sr * (secs + 0.5)), sr);
          var chain = buildMasterChain(ctx, prof, ctx.destination, audio.volume);
          var bus = ctx.createGain(); bus.gain.value = BEAT_BUS_GAIN; bus.connect(chain.input);
          var drums = !!(bars > 0), st = { step: 0, time: 0.05 };
          if (drums) beatAdvance(st, 0.05 + secs, b, bpm || b.bpm, function (step, t) { beatPlayStep(ctx, bus, b, step, t, profileId); });
          (chord || []).forEach(function (n) { startVoiceOn(ctx, chain.input, n, 90, 0.05, prof, false); });
          return ctx.startRendering().then(hashAudioBuffer);
        }
      },
      parse: function (buf) { return parseMidi(buf); },
      keyFit: function (w, n, h) { return playKeyFit(w, n, h); },
      keysRange: function (lo, hi, mode, left, right) { return songKeyboardRange([{ note: lo }, { note: hi }], mode, left, right); },
      keysMode: function () { return playKeysMode(); },
      keysPref: function () { return playKeysPref(); },
      keyRange: function (w, n, v) { return playKeyHeightRange(w, n, v); },
      keyHeight: function () { return { now: playKeyH.now, min: playKeyH.min, max: playKeyH.max, land: playKeyH.land, pad: playKeyH.pad }; },
      keyFace: function () { return { now: playFaceH.now, min: playFaceH.min, max: playFaceH.max, white: playFaceH.white, black: playFaceH.black }; },
      pressDepth: function (vel) { return keyPressDepth(vel); },
      pressDrop: function (vel, face) { return keyPressDrop(vel, face); },
      pressAngle: function (vel) { return play3dPressAngle(vel); },
      maxPressAngle: function () { return PLAY3D_MAX_ANGLE; },
      prop: {
        blackLen: function () { return play3dBlackLenRatio(); },
        width: function () { return play3dWidthRatio(); },
        whiteH: function () { return playWhiteHShare(); },
        defaults: function () { return { blackLen: PLAY3D_BLACK_LEN_DEF, width: PLAY3D_WIDTH_DEF, blackLenMin: PLAY3D_BLACK_LEN_MIN, blackLenMax: PLAY3D_BLACK_LEN_MAX, widthMin: PLAY3D_WIDTH_MIN, widthMax: PLAY3D_WIDTH_MAX, whiteHPort: PLAY_KEY_CAP_PORT, whiteHLand: PLAY_KEY_CAP_LAND, whiteHMin: PLAY_KEY_MIN, whiteHMinPx: PLAY_KEY_MIN_PX, whiteLenMm: PLAY3D_WHITE_LEN_MM, whitePitchMm: PLAY3D_WHITE_PITCH_MM, blackLenMm: PLAY3D_BLACK_LEN_MM }; },
        clampBlackLen: function (v) { return clampBlackLen(v); },
        clampWidth: function (v) { return clampKeyWidth(v); },
        clampWhiteH: function (v, land, viewH) { return clampWhiteH(v, land, viewH); }
      },
      hitTest: function (x, y) { return play3dHitTest(x, y); },
      glideBetween: function (from, to, black) { return notesBetween(from, to, !!black); },
      pointers: function () {
        return Object.keys(keyPointers).map(function (id) {
          var s = keyPointers[id];
          return { id: +id, note: s.note, black: s.black, glided: s.glided };
        });
      },
      camera: function () { if (typeof flushKeyProp === "function") flushKeyProp(); return play3dCameraInfo(); },
      handleCamera: function () { if (typeof flushKeyProp === "function") flushKeyProp(); return play3dHandleMap(); },
      renderer: function () { return play3dActive() ? "3d" : (playGeo ? "svg" : null); },
      geometry: function () {
        if (typeof flushKeyProp === "function") flushKeyProp();
        if (!playGeo) return null;
        var g = playGeo, out = {
          yBack: g.yBack, yFront: g.yFront, yBottom: g.yBottom, yBlack: g.yBlack,
          wBack: g.wBack, wFront: g.wFront, wBottom: g.wBottom, viewW: g.viewW,
          face: g.face, bface: g.bface, tilt: g.tilt, tiltK: g.tiltK, ratio: g.ratio,
          blackLen: g.blackLen, whiteCount: g.whiteCount, keyH: g.keyH, pad: g.pad,
          keys: {}, silhouettes: []
        };
        var i, n, drop, polys, el, sil;
        for (i = 0; i < g.whites.length; i++) {
          n = g.whites[i];
          drop = playKeyDrop(n, false);
          polys = playWhitePolys(g, i, drop);
          el = keyEl(n);
          var cxBack = (playWhiteX(g, i, g.yBack) + playWhiteX(g, i + 1, g.yBack)) / 2;
          out.keys[n] = { black: false, drop: drop, yFront: polys.yFront, cxTop: polys.cxTop, cyTop: polys.cyTop, cxFace: polys.cxFace, cyFace: polys.cyFace, cxBack: cxBack, screenTop: playToScreen(g, polys.cxTop, polys.cyTop), screenFace: playToScreen(g, polys.cxFace, polys.cyFace), screenBack: playToScreen(g, cxBack, g.yBack), bound: el ? el.getAttribute("data-boundary") : null };
        }
        els.keyboard.querySelectorAll(".key.black").forEach(function (k) {
          n = +k.dataset.note;
          drop = playKeyDrop(n, true);
          var b = +k.getAttribute("data-boundary");
          polys = playBlackPolys(g, b, drop, null);
          var bs = playBlackSpan(g, b, g.yBack);
          out.keys[n] = { black: true, drop: drop, yFront: polys.yFront, cxTop: polys.cxTop, cyTop: polys.cyTop, cxFace: polys.cxFace, cyFace: polys.cyFace, cxBack: bs.mid, screenTop: playToScreen(g, polys.cxTop, polys.cyTop), screenFace: playToScreen(g, polys.cxFace, polys.cyFace), screenBack: playToScreen(g, bs.mid, g.yBack), wFront: polys.wFront, boundary: b };
        });
        els.keyboard.querySelectorAll(".key-silhouette").forEach(function (k) {
          var side = k.classList.contains("left") ? "left" : "right";
          polys = playBlackPolys(g, +k.getAttribute("data-boundary"), 0, side);
          out.silhouettes.push({ note: +k.dataset.note, side: side, wFront: polys.wFront, hidden: k.getAttribute("aria-hidden"), pointerEvents: (k.style && getComputedStyle(k).pointerEvents) || "" });
        });
        out.renderer = play3dActive() ? "3d" : "svg";
        if (play3dActive()) play3dGeometryOverlay(out);
        return out;
      },
      whiteX: function (i, y) { return playGeo ? playWhiteX(playGeo, i, y) : null; },
      widthAt: function (y) { return playGeo ? playWidthAt(playGeo, y) : null; },
      drawMs: function (n) {
        n = n || 60;
        var t = performance.now();
        for (var i = 0; i < n; i++) drawHighway();
        return (performance.now() - t) / n;
      }
    },
    debug: {
      open: function () { openDebug(); },
      close: function () { closeDebug(); },
      isOpen: function () { return state.pane === "help"; },
      report: function () { return buildDebugReport(); },
      snapshot: function () { return debugSnapshot(); },
      pane: function (id) {
        if (id) showPane(id);
        return state.pane;
      }
    }
  };

  /* ---------- stable slot widths ----------
     Each readout slot is sized to the widest value it can ever show,
     measured in the font actually on screen, so neighbours never shift. */
  function fitSlots() {
    var nameEl = document.getElementById("last-name");
    if (nameEl) nameEl.style.fontSize = "";
    if (els.panelStats && els.panelStats.hidden) {
      measureSlots();
      sizePaneStage();
      return;
    }
    measureSlots();
    // On narrow screens, shrink the big note name until the Now card fits.
    // Measure the name + MIDI row itself: the card's padding hides an overflow of the row.
    var card = document.querySelector(".now-card .now-grid");
    if (!card || !nameEl) return;
    var size = parseFloat(getComputedStyle(nameEl).fontSize), floor = size * 0.5;
    while (card.scrollWidth > card.clientWidth + 1 && size > floor) {
      size -= 2;
      nameEl.style.fontSize = size + "px";
      measureSlots();
    }
    sizePaneStage();
  }

  function measureSlots() {
    var names = [], nums = [], ranges = [], chans = [];
    for (var n = 0; n < 128; n++) {
      names.push(noteName(n));
      nums.push(String(n));
      ranges.push(noteName(n) + " (" + n + ")");
    }
    for (var c = 1; c <= 16; c++) chans.push(String(c));
    var slots = [
      ["last-name", names, "width"],
      ["last-num", nums], ["last-vel", nums], ["held-count", nums],
      ["seen-low", ranges], ["seen-high", ranges],
      ["last-ch", chans], ["sustain", ["on", "off"]]
    ];
    slots.forEach(function (s) {
      var el = document.getElementById(s[0]);
      // Hidden (e.g. the page opened in Play): measuring would give 0, so keep the CSS size until shown.
      if (!el || !el.getClientRects().length) return;
      var prop = s[2] || "minWidth", keep = el.textContent;
      el.style.width = ""; el.style.minWidth = "";
      // Inline spans ignore widths, so they become inline-blocks for good.
      if (getComputedStyle(el).display === "inline") el.style.display = "inline-block";
      var w = 0;
      s[1].forEach(function (t) {
        el.textContent = t;
        w = Math.max(w, el.getBoundingClientRect().width);
      });
      el.textContent = keep;
      el.style[prop] = Math.ceil(w) + "px";
    });
  }


  /* ---------- troubleshooting panel ---------- */

  var DEBUG_EVENT_MAX = 20;
  var debugState = {
    open: false,
    accessAt: 0,
    refreshCount: 0,
    lastRefreshReason: "",
    lastRefreshAt: 0,
    lastStateChange: null,
    lastMidi: null,
    lastPollAt: 0,
    lastPollResult: "",
    lastReturnAt: 0,
    events: []
  };
  var copyResetTimer = null;

  function fmtDebugTime(ms) {
    if (!ms) return "—";
    var d = new Date(ms);
    try {
      return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
    } catch (e) {
      return d.toISOString();
    }
  }

  function debugEvent(text) {
    debugState.events.push({ t: Date.now(), text: text });
    if (debugState.events.length > DEBUG_EVENT_MAX) {
      debugState.events = debugState.events.slice(-DEBUG_EVENT_MAX);
    }
    if (debugState.open) renderDebug();
  }

  function noteDebugPoll(count) {
    debugState.lastPollAt = Date.now();
    debugState.lastPollResult = count ? "found" : "none";
    if (count) {
      debugEvent("Poll found " + count + " input" + (count === 1 ? "" : "s") + ".");
    } else {
      debugEvent("Poll found no inputs.");
    }
  }

  function noteDebugStateChange(port) {
    if (!port) return;
    var rec = {
      t: Date.now(),
      name: port.name || port.id || "MIDI port",
      type: port.type || "",
      state: port.state || "",
      connection: port.connection || "",
      id: port.id || ""
    };
    debugState.lastStateChange = rec;
    var label = rec.name + (rec.type ? " (" + rec.type + ")" : "");
    debugEvent("State change: " + label + " is " + (rec.state || "unknown") + ".");
  }

  function noteDebugMidi(bytes) {
    debugState.lastMidi = { t: Date.now(), bytes: Array.prototype.slice.call(bytes) };
    if (debugState.open) renderDebug();
  }

  function listDebugPorts(map) {
    var list = [];
    if (!map || !map.forEach) return list;
    map.forEach(function (port) {
      list.push({
        name: port.name || "Unnamed device",
        manufacturer: port.manufacturer || "",
        state: port.state || "unknown",
        connection: port.connection || "unknown",
        id: port.id || "",
        type: port.type || ""
      });
    });
    return list;
  }

  function permLabel() {
    if (state.permState === "granted" || state.permState === "prompt" || state.permState === "denied") {
      return state.permState;
    }
    return "unknown";
  }

  function debugSnapshot() {
    var inputs = state.access ? listDebugPorts(state.access.inputs) : [];
    var outputs = state.access ? listDebugPorts(state.access.outputs) : [];
    var polling = !!(autoDetectTimer && canAutoDetect());
    return {
      midiSupported: midiSupported(),
      browser: BROWSER_NAME || "Unknown",
      userAgent: navigator.userAgent || "",
      secure: isSecure(),
      permission: permLabel(),
      hasAccess: !!state.access,
      accessAt: debugState.accessAt,
      refreshCount: debugState.refreshCount,
      lastRefreshReason: debugState.lastRefreshReason,
      lastRefreshAt: debugState.lastRefreshAt,
      inputs: inputs,
      outputs: outputs,
      lastStateChange: debugState.lastStateChange,
      lastMidi: debugState.lastMidi,
      polling: polling,
      lastPollAt: debugState.lastPollAt,
      lastPollResult: debugState.lastPollResult,
      pageHidden: !!document.hidden,
      lastReturnAt: debugState.lastReturnAt,
      soundProfile: audio.profile,
      events: debugState.events.slice()
    };
  }

  function connectedInputs(snap) {
    return snap.inputs.filter(function (p) { return p.state === "connected"; });
  }

  function debugVerdict(snap) {
    if (!snap.midiSupported) return "This browser has no Web MIDI.";
    if (!snap.secure) return "This page is not in a secure context, so MIDI is unavailable.";
    if (snap.permission === "denied") return "MIDI permission denied.";
    if (snap.permission === "prompt" && !snap.hasAccess) {
      return "MIDI permission has not been granted.";
    }
    var live = connectedInputs(snap);
    if (live.length === 1) return "Keyboard connected: " + live[0].name + ".";
    if (live.length > 1) {
      return "Keyboards connected: " + live.map(function (p) { return p.name; }).join(", ") + ".";
    }
    if (snap.hasAccess) return "Browser sees no MIDI keyboard";
    return "MIDI access has not been obtained.";
  }

  // Sentence case for Help value cells we word ourselves. Leaves times, the
  // dash placeholder, and already-capital or non-letter starts unchanged.
  function sentenceCase(s) {
    if (s == null || s === "") return s;
    s = String(s);
    if (s === "—" || s.charAt(0) === "—") return s;
    var c = s.charAt(0);
    if (c < "a" || c > "z") return s;
    return c.toUpperCase() + s.slice(1);
  }

  function describeAccess(snap) {
    if (!snap.hasAccess) return "Not obtained";
    return "Obtained at " + fmtDebugTime(snap.accessAt);
  }

  function describeRefresh(snap) {
    return String(snap.refreshCount) + " time" + (snap.refreshCount === 1 ? "" : "s");
  }

  function describeLastRefresh(snap) {
    if (!snap.lastRefreshReason) return "—";
    return sentenceCase(snap.lastRefreshReason) + " (" + fmtDebugTime(snap.lastRefreshAt) + ")";
  }

  function describeAuto(snap) {
    var s = "Polling " + (snap.polling ? "on" : "off");
    if (snap.lastPollAt) {
      s += ", last poll " + fmtDebugTime(snap.lastPollAt);
      if (snap.lastPollResult === "found") s += " (found a device)";
      else if (snap.lastPollResult === "none") s += " (none)";
    }
    return s;
  }

  function describePage(snap) {
    var s = snap.pageHidden ? "Hidden" : "Visible";
    if (snap.lastReturnAt) s += ", last returned " + fmtDebugTime(snap.lastReturnAt);
    return s;
  }

  function describeStateChange(rec) {
    if (!rec) return "—";
    return fmtDebugTime(rec.t) + ", " + rec.name + (rec.type ? " (" + rec.type + ")" : "") + ", " + (rec.state || "unknown");
  }

  function describeMidi(rec) {
    if (!rec) return "—";
    return fmtDebugTime(rec.t) + ", " + hexBytes(rec.bytes);
  }

  function renderPort(p) {
    var meta = [];
    if (p.manufacturer) meta.push(p.manufacturer);
    meta.push((p.state || "unknown") + ", " + (p.connection || "unknown"));
    return "<div class=\"debug-port\">" +
      "<div class=\"debug-port-name\">" + escapeHtml(p.name) + "</div>" +
      "<div class=\"debug-port-meta\">" + escapeHtml(meta.join(" · ")) + "</div>" +
      (p.id ? "<div class=\"debug-port-id\">Id: " + escapeHtml(p.id) + "</div>" : "") +
      "</div>";
  }

  function renderPortGroup(label, ports) {
    var html = "<div class=\"debug-sub\">" + escapeHtml(label) + "</div>";
    if (!ports.length) return html + "<p class=\"debug-none\">None</p>";
    return html + "<div class=\"debug-ports\">" + ports.map(renderPort).join("") + "</div>";
  }

  function gridRow(label, value, extraClass) {
    return "<div class=\"k\">" + escapeHtml(label) + "</div>" +
      "<div class=\"v" + (extraClass ? " " + extraClass : "") + "\">" + escapeHtml(value) + "</div>";
  }

  function section(title, inner) {
    return "<section class=\"debug-section\"><h3 class=\"debug-h\">" + escapeHtml(title) + "</h3>" + inner + "</section>";
  }

  // Android app only: the phone's own USB and MIDI view, as label/value rows.
  function nativeDiagRows() {
    if (!window.AplusNative || typeof window.AplusNative.diag !== "function") return null;
    var d;
    try { d = JSON.parse(window.AplusNative.diag()); } catch (e) { return [["Native diagnostics", "Unreadable: " + e]]; }
    var yn = function (v) { return v ? "Yes" : "No"; };
    var usbMidi = (d.usb || []).filter(function (u) {
      return (u.interfaces || []).some(function (i) { return i[0] === 1 && i[1] === 3; });
    });
    var rows = [
      ["Android", "API " + d.sdk],
      ["MIDI feature", yn(d.featureMidi)],
      ["USB host", yn(d.featureUsbHost)],
      ["MidiManager", yn(d.midiManager)]
    ];
    if (usbMidi.length && !(d.midi || []).length) {
      rows.push(["Verdict", "Android sees a USB MIDI device, but its MIDI service lists none."]);
    } else if (!(d.usb || []).length) {
      rows.push(["Verdict", "Android sees no USB device. Check the cable, the OTG adapter and the USB-C port setting."]);
    }
    (d.midi || []).forEach(function (m) {
      rows.push(["MIDI device " + (m.id == null ? "" : "#" + m.id),
        m.name + " · in " + m.inputs + ", out " + m.outputs + " · " + m.open]);
    });
    (d.usb || []).forEach(function (u) {
      rows.push(["USB device", u.name + " · " + u.vendorId + ":" + u.productId +
        " · permission " + (u.permission ? "yes" : "no") + " · interfaces " +
        (u.interfaces || []).map(function (i) { return i[0] + "/" + i[1] + (i[0] === 1 && i[1] === 3 ? " (MIDI)" : ""); }).join(", ")]);
    });
    if (d.sound) {
      var so = d.sound;
      rows.push(["Native sound", !so.available ? "Unavailable" + (so.error ? ": " + so.error : "") :
        (so.running ? "Running · " + so.rate + " Hz · burst " + so.burst + " · buffer " + so.bufferFrames +
          " frames (" + so.bufferMs + " ms) · underruns " + so.underruns : "Idle") +
        " · piano " + (so.pianoNative ? "native" : "web") + " · service " + (so.service ? "on" : "off") +
        (so.error ? " · " + so.error : "")]);
    }
    if (d.usbLink || (d.usbPackets || []).length) {
      rows.push(["USB link", (d.usbLink ? "Connected" : "Not connected") + " · " + (d.usbPackets || []).length +
        " packets listed, newest first · " + (d.usbActiveSensing || 0) + " active-sensing packets not listed"]);
      d.usbPackets.slice().reverse().forEach(function (pk) { rows.push(["USB packet", pk]); });
    }
    (d.events || []).slice().reverse().forEach(function (e) { rows.push(["App event", e]); });
    return rows;
  }

  function buildDebugReport() {
    var snap = debugSnapshot();
    var lines = [];
    lines.push("A+Piano troubleshooting report");
    lines.push("Time: " + new Date().toLocaleString());
    lines.push("");
    lines.push(debugVerdict(snap));
    lines.push("");
    lines.push("Devices");
    lines.push("  Inputs (" + snap.inputs.length + ")");
    if (!snap.inputs.length) {
      lines.push("    None");
    } else {
      snap.inputs.forEach(function (p) {
        var meta = [];
        if (p.manufacturer) meta.push(p.manufacturer);
        meta.push((p.state || "unknown") + ", " + (p.connection || "unknown"));
        lines.push("    " + p.name);
        lines.push("      " + meta.join(" · "));
        if (p.id) lines.push("      Id: " + p.id);
      });
    }
    lines.push("  Outputs (" + snap.outputs.length + ")");
    if (!snap.outputs.length) {
      lines.push("    None");
    } else {
      snap.outputs.forEach(function (p) {
        var meta = [];
        if (p.manufacturer) meta.push(p.manufacturer);
        meta.push((p.state || "unknown") + ", " + (p.connection || "unknown"));
        lines.push("    " + p.name);
        lines.push("      " + meta.join(" · "));
        if (p.id) lines.push("      Id: " + p.id);
      });
    }
    lines.push("");
    lines.push("Connection");
    lines.push("  Permission: " + sentenceCase(snap.permission));
    lines.push("  MIDI access: " + describeAccess(snap));
    lines.push("  Refreshed: " + describeRefresh(snap));
    if (snap.lastRefreshReason) lines.push("  Last refresh: " + describeLastRefresh(snap));
    lines.push("  Auto-detect: " + describeAuto(snap));
    lines.push("  Last statechange: " + describeStateChange(snap.lastStateChange));
    lines.push("  Last MIDI message: " + describeMidi(snap.lastMidi));
    lines.push("");
    lines.push("Browser");
    lines.push("  Web MIDI support: " + (snap.midiSupported ? "Yes" : "No"));
    lines.push("  Secure context: " + (snap.secure ? "Yes" : "No"));
    lines.push("  Page: " + describePage(snap));
    lines.push("  Browser: " + snap.browser);
    lines.push("  Sound profile: " + soundProfile(snap.soundProfile).label);
    lines.push("  User agent: " + (snap.userAgent || "—"));
    lines.push("");
    var nrows = nativeDiagRows();
    if (nrows) {
      lines.push("Native USB/MIDI");
      nrows.forEach(function (r) { lines.push("  " + r[0] + ": " + r[1]); });
      lines.push("");
    }
    lines.push("Event log");
    if (!snap.events.length) {
      lines.push("  (none)");
    } else {
      snap.events.slice().reverse().forEach(function (e) {
        lines.push("  " + fmtDebugTime(e.t) + "  " + e.text);
      });
    }
    lines.push("");
    return lines.join("\n");
  }

  function renderDebug() {
    if (!debugState.open) return;
    var snap = debugSnapshot();
    if (els.debugSummary) {
      els.debugSummary.textContent = soundLoadError ? soundLoadError : debugVerdict(snap);
    }
    if (!els.debugBody) return;
    var ev = snap.events.slice().reverse().map(function (e) {
      return "<li><span class=\"t\">" + escapeHtml(fmtDebugTime(e.t)) + "</span>" +
        "<span class=\"m\">" + escapeHtml(e.text) + "</span></li>";
    }).join("");
    var conn = "<div class=\"debug-grid\">" +
      gridRow("Permission", sentenceCase(snap.permission)) +
      gridRow("MIDI access", describeAccess(snap)) +
      gridRow("Refreshed", describeRefresh(snap)) +
      (snap.lastRefreshReason ? gridRow("Last refresh", describeLastRefresh(snap)) : "") +
      gridRow("Auto-detect", describeAuto(snap)) +
      gridRow("Last statechange", describeStateChange(snap.lastStateChange)) +
      gridRow("Last MIDI message", describeMidi(snap.lastMidi)) +
      "</div>";
    var browser = "<div class=\"debug-grid\">" +
      gridRow("Web MIDI", snap.midiSupported ? "Yes" : "No") +
      gridRow("Secure context", snap.secure ? "Yes" : "No") +
      gridRow("Page", describePage(snap)) +
      gridRow("Browser", snap.browser) +
      gridRow("Sound data", soundLoadError ? soundLoadError : (soundDataReady ? "Loaded" : "Loading")) +
      gridRow("Sound profile", (soundDataReady && soundProfile(snap.soundProfile)) ? soundProfile(snap.soundProfile).label : "—") +
      gridRow("User agent", snap.userAgent || "—", "debug-ua") +
      "</div>";
    var nrows = nativeDiagRows();
    var events = ev
      ? "<ul class=\"debug-events\">" + ev + "</ul>"
      : "<p class=\"debug-none\">No events yet.</p>";
    els.debugBody.innerHTML =
      section("Devices", renderPortGroup("Inputs", snap.inputs) + renderPortGroup("Outputs", snap.outputs)) +
      section("Connection", conn) +
      section("Browser", browser) +
      (nrows ? section("Native USB/MIDI", "<div class=\"debug-grid\">" + nrows.map(function (r) { return gridRow(r[0], r[1]); }).join("") + "</div>") : "") +
      section("Event log", events);
  }

  function isDebugHash() {
    return /^#debug$/i.test(location.hash || "");
  }

  function setDebugHash(open) {
    if (open) {
      if (!isDebugHash()) {
        if (history.replaceState) history.replaceState(null, "", "#debug");
        else location.hash = "debug";
      }
    } else if (isDebugHash()) {
      if (history.replaceState) {
        history.replaceState(null, "", location.pathname + location.search);
      } else {
        location.hash = "";
      }
    }
  }

  function loadPanePref() {
    try {
      var v = localStorage.getItem(PANE_STORE_KEY);
      if (PANE_IDS.indexOf(v) !== -1) return v;
    } catch (e) {}
    return "stats";
  }

  function savePanePref(id) {
    try { localStorage.setItem(PANE_STORE_KEY, id); } catch (e) {}
  }

  function sizePaneStage() {
    var stage = els.paneStage, stats = els.panelStats;
    if (!stage || !stats) return;
    var hideAgain = false;
    var prevVis = stats.style.visibility;
    var prevPos = stats.style.position;
    var prevWidth = stats.style.width;
    var prevInset = stats.style.inset;
    if (stats.hidden) {
      hideAgain = true;
      stats.hidden = false;
      stats.style.visibility = "hidden";
      stats.style.position = "absolute";
      stats.style.inset = "0 auto auto 0";
      stats.style.width = "100%";
    }
    var h = Math.ceil(stats.getBoundingClientRect().height);
    if (hideAgain) {
      stats.hidden = true;
      stats.style.visibility = prevVis;
      stats.style.position = prevPos;
      stats.style.width = prevWidth;
      stats.style.inset = prevInset;
    }
    if (h > 0) stage.style.setProperty("--pane-h", h + "px");
  }

  function showPane(id, opts) {
    if (PANE_IDS.indexOf(id) === -1) id = "stats";
    state.pane = id;
    debugState.open = id === "help";
    var i;
    for (i = 0; i < PANE_IDS.length; i++) {
      var name = PANE_IDS[i];
      var tab = document.getElementById("tab-" + name);
      var panel = document.getElementById("panel-" + name);
      var on = name === id;
      if (tab) {
        tab.setAttribute("aria-selected", on ? "true" : "false");
        tab.tabIndex = on ? 0 : -1;
      }
      if (panel) panel.hidden = !on;
    }
    if (id === "help") {
      setDebugHash(true);
      renderDebug();
    } else {
      setDebugHash(false);
    }
    if (id === "stats") fitSlots();
    else sizePaneStage();
    if (!opts || opts.remember !== false) savePanePref(id);
    if (id === "help" && document.body.classList.contains("mode-play") && !(opts && opts.fromBoot)) {
      setPlaySheet(true);
      openPlayPanel("test");
    }
  }

  function onPaneSwitchKey(e) {
    var dir = 0;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") dir = 1;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") dir = -1;
    else if (e.key === "Home") dir = "start";
    else if (e.key === "End") dir = "end";
    else return;
    e.preventDefault();
    var idx = PANE_IDS.indexOf(state.pane);
    if (idx < 0) idx = 0;
    if (dir === "start") idx = 0;
    else if (dir === "end") idx = PANE_IDS.length - 1;
    else idx = (idx + dir + PANE_IDS.length) % PANE_IDS.length;
    showPane(PANE_IDS[idx]);
    var tab = document.getElementById("tab-" + PANE_IDS[idx]);
    if (tab) focusEl(tab);
  }

  function openDebug() { showPane("help"); }

  function closeDebug() { showPane("stats"); }

  function toggleDebug() {
    if (state.pane === "help") showPane("stats");
    else showPane("help");
  }

  function copyDebugReport() {
    var text = buildDebugReport();
    function ok() {
      if (!els.btnDebugCopy) return;
      els.btnDebugCopy.textContent = "Copied";
      if (copyResetTimer) clearTimeout(copyResetTimer);
      copyResetTimer = setTimeout(function () {
        if (els.btnDebugCopy) els.btnDebugCopy.textContent = "Copy report";
      }, 1500);
    }
    function fallback() {
      try {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        var worked = document.execCommand("copy");
        document.body.removeChild(ta);
        if (worked) ok();
      } catch (e) {}
    }
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(text).then(ok, fallback);
    } else {
      fallback();
    }
    return text;
  }


  function hashAudioBuffer(buf) {
    var d = buf.getChannelData(0), peak = 0, sum = 0, h = 2166136261, i, a, q;
    for (i = 0; i < d.length; i++) {
      a = d[i] < 0 ? -d[i] : d[i];
      if (a > peak) peak = a;
      sum += d[i] * d[i];
      q = Math.round(d[i] * 32767);
      if (q < -32768) q = -32768;
      if (q > 32767) q = 32767;
      h ^= (q + 32768) & 255; h = Math.imul(h, 16777619);
      h ^= ((q + 32768) >> 8) & 255; h = Math.imul(h, 16777619);
    }
    return { peak: peak, rms: Math.sqrt(sum / d.length), n: d.length, hash: (h >>> 0).toString(16) };
  }

  function failSoundData(err) {
    var msg = (err && err.message) ? err.message : String(err || "unknown error");
    soundLoadError = "Sound data failed to load, so the piano and beats are silent. " + msg;
    soundDataReady = false;
    try { logEvent(soundLoadError); } catch (e) {}
    if (debugState && debugState.open) renderDebug();
  }

  function applySoundData(data) {
    if (!data || data.version !== 1) throw new Error("sound.json: unsupported version");
    var voices = data.voices, profiles = data.profiles, drums = data.drums, beatsData = data.beats;
    if (!voices || !voices.presets || !voices.default || !voices.presets[voices.default]) {
      throw new Error("sound.json: missing voices");
    }
    if (!profiles || !profiles["full-range"] || !profiles["small-speaker"]) {
      throw new Error("sound.json: missing profiles");
    }
    if (!drums || !drums.hits || typeof drums.busGain !== "number") {
      throw new Error("sound.json: missing drums");
    }
    if (!beatsData || !Array.isArray(beatsData.patterns) || !beatsData.patterns.length) {
      throw new Error("sound.json: missing beats");
    }
    SOUND_PROFILES = profiles;
    DEFAULT_VOICE = voices.default;
    VOICE_IDS = (voices.ids && voices.ids.length) ? voices.ids.slice() : Object.keys(voices.presets);
    VOICE_PRESETS = voices.presets;
    BEAT_BUS_GAIN = drums.busGain;
    if (Array.isArray(drums.voices) && drums.voices.length) BEAT_VOICES = drums.voices.slice();
    if (drums.levels) BEAT_LEVEL = drums.levels;
    if (drums.hits) DRUM_HITS = drums.hits;
    if (drums.env) DRUM_ENV = drums.env;
    if (typeof drums.noiseSeed === "number") DRUM_NOISE_SEED = drums.noiseSeed;
    if (typeof beatsData.bpmMin === "number") BEAT_BPM_MIN = beatsData.bpmMin;
    if (typeof beatsData.bpmMax === "number") BEAT_BPM_MAX = beatsData.bpmMax;
    if (beatsData.scheduler) {
      if (typeof beatsData.scheduler.tickMs === "number") BEAT_TICK_MS = beatsData.scheduler.tickMs;
      if (typeof beatsData.scheduler.ahead === "number") BEAT_AHEAD = beatsData.scheduler.ahead;
    }
    BEATS = beatsData.patterns;
    if (beatsData.defaultId && beatById(beatsData.defaultId).id === beatsData.defaultId) beats.id = beatsData.defaultId;
    loadSoundPref();
    fillBeatList();
    loadBeatPrefs();
    syncVoiceUI();
    if (typeof syncLibUI === "function") syncLibUI(true);
    soundDataReady = true;
    soundLoadError = "";
    syncNativeSound();
  }

  function adoptSoundData() {
    if (soundDataReady) return Promise.resolve();
    if (window.__apSoundData) {
      applySoundData(window.__apSoundData);
      soundDataReady = true;
      return Promise.resolve();
    }
    var src = soundDataWait || window.__apSound;
    if (!src || !src.then) {
      src = window.fetch
        ? fetch("data/sound.json?v=" + ASSET_VERSION).then(function (r) {
            if (!r.ok) throw new Error("sound.json " + r.status);
            return r.json();
          })
        : Promise.reject(new Error("sound.json: no fetch"));
    }
    soundDataWait = src.then(function (data) {
      window.__apSoundData = data;
      if (!soundDataReady) applySoundData(data);
      return data;
    }).catch(function (err) { failSoundData(err); });
    return soundDataWait;
  }

  /* ---------- boot ---------- */

  adoptSoundData();
  buildKeyboard();
  requestAnimationFrame(rebuildKeyboard);
  fitSlots();
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitSlots);
  window.addEventListener("resize", fitSlots);
  if (!midiSupported() || !isSecure()) {
    setStatus("err", unsupportedReason());
    // Tapping can't help in a browser without MIDI.
    if (!midiSupported()) document.body.classList.add("no-midi");
  } else {
    // Stay on the checking status until the permission check resolves.
    // Do not show the tap-to-connect state here: that would flash the button.
    loadKeyboards();
    checkPermission();
    bootTimer = setTimeout(function () {
      bootTimer = null;
      if (!bootDecided) showFirstVisit();
    }, MIDI_CHECK_TIMEOUT);
  }
  if (isDebugHash()) showPane("help", { remember: false, fromBoot: true });
  else showPane(loadPanePref(), { remember: false, fromBoot: true });
  sizePaneStage();

  /* ---------- Arcade > Space Invaders v1 ----------
     Baddies drop straight down the lanes of the visible keys; pressing a key fires a shot up its lane. */
  var GAME_STORE_KEY = "aplus.game.v1";
  var GAME_SHIELDS = 3;
  // Two-frame pixel invaders (rows of 0/1).
  var GAME_SPRITES = [
    ["00100000100", "00010001000", "00111111100", "01101110110", "11111111111", "10111111101", "10100000101", "00011011000"],
    ["00100000100", "10010001001", "10111111101", "11101110111", "11111111111", "01111111110", "00100000100", "01000000010"]
  ];
  var game = { on: false, over: false, score: 0, combo: 0, shields: GAME_SHIELDS, pace: 1, kills: 0,
    baddies: [], shots: [], parts: [], flash: 0, spawnIn: 0, raf: 0, last: 0, floor: 0, nextId: 1 };
  var gameSaved = (function () {
    try { var v = JSON.parse(localStorage.getItem(GAME_STORE_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch (e) { return {}; }
  })();
  var gameBest = Math.max(0, parseInt(gameSaved.best, 10) || 0);
  // Settings (saved in aplus.game.v1 alongside best).
  function gamePaceSetting(v) { v = Math.round((+v) * 2) / 2; return v >= 1 && v <= 8 ? v : 1; }
  var gameSet = {
    key: (function () {
      var ids = ["auto", "c", "g", "d", "a", "e", "f", "bb", "eb", "am", "em", "dm", "chromatic"];
      if (ids.indexOf(gameSaved.key) >= 0) return gameSaved.key;
      // Older saves used Keys Auto/White/All.
      return gameSaved.keys === "white" ? "c" : gameSaved.keys === "all" ? "chromatic" : "auto";
    })(),
    labels: gameSaved.labels === "hide" ? "hide" : "show",
    startPace: gamePaceSetting(gameSaved.startPace),
    shields: +gameSaved.shields === 1 || +gameSaved.shields === 5 ? +gameSaved.shields : 3
  };
  function saveGameStore() {
    try { localStorage.setItem(GAME_STORE_KEY, JSON.stringify({ best: gameBest, key: gameSet.key, labels: gameSet.labels, startPace: gameSet.startPace, shields: gameSet.shields })); } catch (e) {}
  }
  function syncGameSettingsUI() {
    [["play-game-labels", gameSet.labels], ["play-game-shield-count", String(gameSet.shields)]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) { r.checked = r.value === pair[1]; });
    });
    var sl = gameEl("play-game-start-pace");
    if (sl) { sl.value = String(gameSet.startPace); sl.setAttribute("aria-valuetext", gameSet.startPace.toFixed(1)); }
    var out = gameEl("play-game-start-pace-out");
    if (out) out.textContent = gameSet.startPace.toFixed(1);
    var sel = gameEl("play-game-key");
    if (sel) sel.value = gameSet.key;
  }
  var arcadeView = "list"; // "list" | "invaders" | "ntn" | "simon"
  function arcadeTab(tab) {
    arcadeView = tab === "ntn" || tab === "invaders" || tab === "simon" ? tab : "list";
    var list = gameEl("play-arcade-list"), gi = gameEl("play-game"), nt = gameEl("play-ntn");
    if (list) list.hidden = arcadeView !== "list";
    if (gi) gi.hidden = arcadeView !== "invaders";
    if (nt) nt.hidden = arcadeView !== "ntn";
    var sm = gameEl("play-simon");
    if (sm) sm.hidden = arcadeView !== "simon";
    var title = playTitleEl();
    if (title && sheetTab === "arcade") title.textContent = arcadeView === "ntn" ? "Name that Note" : arcadeView === "invaders" ? "Space Invaders" : arcadeView === "simon" ? "Simon Says" : "Arcade";
    syncGameBest();
    if (typeof syncNtnUI === "function") syncNtnUI();
    if (typeof syncSimonUI === "function") syncSimonUI();
  }
  // Back from a game's settings returns to the Arcade game list.
  function arcadeBack() {
    if (sheetTab !== "arcade" || arcadeView === "list" || !pe.sheet || pe.sheet.hidden) return false;
    arcadeTab("list");
    return true;
  }

  function gameEl(id) { return document.getElementById(id); }

  // Lanes of the keys currently on screen: { note, black, x (center), w, top }, in screen px.
  function gameLanes() {
    var sc = document.getElementById("kb-scroll"), view = sc ? sc.getBoundingClientRect() : { left: 0, right: window.innerWidth };
    var out = [], floor = Infinity;
    els.keyboard.querySelectorAll(".key[data-note]").forEach(function (el) {
      if (el.classList.contains("key-silhouette") || el.getAttribute("aria-hidden") === "true") return;
      var note = +el.dataset.note, r = el.getBoundingClientRect(), top = fountainKeyTop(note);
      if (!r.width || r.right <= view.left + 1 || r.left >= view.right - 1) return;
      var y = top ? top.y : r.top;
      floor = Math.min(floor, y);
      out.push({ note: note, black: el.classList.contains("black"), x: top ? top.x : r.left + r.width / 2, w: r.width, top: y });
    });
    game.floor = isFinite(floor) ? floor : window.innerHeight;
    return out;
  }
  function gameLane(note, lanes) {
    lanes = lanes || gameLanes();
    for (var i = 0; i < lanes.length; i++) if (lanes[i].note === note) return lanes[i];
    return null;
  }

  function syncGameBest() {
    var b = gameEl("play-game-best");
    if (b) b.textContent = String(gameBest);
    var lb = gameEl("play-arcade-best-invaders");
    if (lb) lb.textContent = String(gameBest);
    var t = gameEl("play-game-toggle");
    if (t) t.textContent = game.on ? "Stop" : "Start";
  }

  function syncGameHud() {
    var s = gameEl("play-game-score"), c = gameEl("play-game-combo"), p = gameEl("play-game-pace"), sh = gameEl("play-game-shields");
    if (s) s.textContent = String(game.score);
    if (c) c.textContent = "×" + game.combo;
    if (p) p.textContent = game.pace.toFixed(1);
    if (sh) {
      if (sh.children.length !== gameSet.shields) { sh.innerHTML = ""; for (var n = 0; n < gameSet.shields; n++) sh.appendChild(document.createElement("i")); }
      sh.setAttribute("aria-label", game.shields + " of " + gameSet.shields + " shields");
      Array.prototype.forEach.call(sh.children, function (i, k) { i.classList.toggle("lost", k >= game.shields); });
    }
  }

  function gameShowOver(show) {
    var card = gameEl("play-game-over");
    if (!card) return;
    card.hidden = !show;
    if (show) {
      gameEl("play-game-over-score").textContent = String(game.score);
      gameEl("play-game-over-best").textContent = String(gameBest);
    }
  }

  function gameClearCanvas() {
    var cv = gameEl("play-game-canvas");
    if (cv) cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
  }

  function gameStart() {
    if (play.playing) setPlaying(false);
    if (beats.playing) beatStop();
    ntnStop(false);
    simonStop(false);
    game.on = true; game.over = false;
    game.score = 0; game.combo = 0; game.shields = gameSet.shields; game.pace = gameSet.startPace; game.kills = 0;
    game.baddies = []; game.shots = []; game.parts = []; game.flash = 0; game.spawnIn = 0.6;
    gameShowOver(false);
    setPlaySheet(false);
    gameEl("play-game-hud").hidden = false;
    syncGameHud();
    syncGameBest();
    updatePlayChrome();
    game.last = performance.now();
    if (!game.raf) game.raf = requestAnimationFrame(gameFrame);
  }

  // Stop and clean up: cancel the frame, clear canvas, HUD and Game Over card.
  function gameStop(reopen) {
    if (!game || (!game.on && !game.raf)) { if (reopen && game) gameOpenPanel(); return; }
    game.on = false; game.over = false;
    if (game.raf) { cancelAnimationFrame(game.raf); game.raf = 0; }
    game.baddies = []; game.shots = []; game.parts = []; game.flash = 0;
    gameClearCanvas();
    var hud = gameEl("play-game-hud");
    if (hud) hud.hidden = true;
    gameShowOver(false);
    syncGameBest();
    if (reopen) gameOpenPanel();
    updatePlayChrome();
  }

  function gameOpenPanel() {
    setPlaySheet(true);
    openPlayPanel("arcade");
    arcadeTab("invaders");
    syncGameBest();
  }

  function gameEnd() {
    game.over = true;
    game.baddies = []; game.shots = [];
    if (game.score > gameBest) {
      gameBest = game.score;
      saveGameStore();
    }
    syncGameHud();
    syncGameBest();
    gameShowOver(true);
  }

  function gameSpawn() {
    var lanes = gameLanes();
    var busy = {};
    game.baddies.forEach(function (b) { busy[b.note] = true; });
    // Auto: white keys below pace 3.0, all keys from 3.0 up. A musical key: only its scale notes (Simon Says' scale definitions).
    var scale = gameSet.key !== "auto" && SIMON_KEYS[gameSet.key] ? SIMON_KEYS[gameSet.key][1] : null;
    var okLane = scale ? function (l) { return scale.indexOf(l.note % 12) >= 0; } : function (l) { return !l.black || game.pace >= 3; };
    var allowed = lanes.filter(okLane);
    if (!allowed.length) allowed = lanes;
    var pool = allowed.filter(function (l) { return !busy[l.note]; });
    if (!pool.length) pool = allowed;
    if (!pool.length) return;
    var l = pool[Math.floor(Math.random() * pool.length)];
    var hud = gameEl("play-game-hud");
    game.baddies.push({ id: game.nextId++, note: l.note, y: (hud ? hud.getBoundingClientRect().bottom : 0) + 26 }); // below the HUD
  }

  // Any key press (touch, mouse, MIDI) fires a shot straight up that key's lane.
  function gameNoteOn(note) {
    if (!game.on || game.over) return;
    var l = gameLane(note);
    if (!l) return;
    game.shots.push({ note: note, y: l.top });
  }

  function gameBurst(x, y, n) {
    for (var i = 0; i < n; i++) {
      var a = Math.random() * Math.PI * 2, v = 60 + Math.random() * 160;
      game.parts.push({ x: x, y: y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, age: 0, life: 0.35 + Math.random() * 0.25, r: 1.6 + Math.random() * 1.8 });
    }
  }

  function gameHit(b, lanes) {
    var l = gameLane(b.note, lanes);
    game.baddies.splice(game.baddies.indexOf(b), 1);
    game.combo += 1;
    game.score += 10 * game.combo;
    game.kills += 1;
    game.pace = Math.min(10, gameSet.startPace + game.kills * 0.12);
    if (l) gameBurst(l.x, b.y, 16);
    syncGameHud();
  }

  function gameFrame(now) {
    game.raf = 0;
    if (!game.on) return;
    var dt = Math.min(0.05, (now - game.last) / 1000);
    game.last = now;
    var lanes = gameLanes(), floor = game.floor, i, b, s, l;
    var k = (game.pace - 1) / 9;
    var speed = 55 + 150 * k;          // px/s down: ~55 at pace 1.0, ~205 at pace 10.0
    var shotSpeed = 900;
    if (!game.over) {
      game.spawnIn -= dt;
      if (game.spawnIn <= 0) { gameSpawn(); game.spawnIn = 1.9 - 1.3 * k; }
      for (i = game.baddies.length - 1; i >= 0; i--) {
        b = game.baddies[i];
        b.y += speed * dt;
        l = gameLane(b.note, lanes);
        if (b.y + 12 >= floor || !l) {
          game.baddies.splice(i, 1);
          game.shields -= 1;
          game.combo = 0;
          game.flash = 0.35;
          if (l) gameBurst(l.x, floor - 6, 8);
          syncGameHud();
          if (game.shields <= 0) { game.shields = 0; gameEnd(); break; }
        }
      }
      for (i = game.shots.length - 1; i >= 0; i--) {
        s = game.shots[i];
        var prev = s.y;
        s.y -= shotSpeed * dt;
        // lowest baddie in this lane
        var target = null;
        for (var j = 0; j < game.baddies.length; j++) {
          b = game.baddies[j];
          if (b.note === s.note && (!target || b.y > target.y)) target = b;
        }
        if (target && s.y <= target.y + 12 && prev >= target.y - 12) {
          game.shots.splice(i, 1);
          gameHit(target, lanes);
        } else if (s.y < -20) {
          game.shots.splice(i, 1);
        }
      }
    }
    for (i = game.parts.length - 1; i >= 0; i--) {
      var q = game.parts[i];
      q.age += dt;
      if (q.age >= q.life) { game.parts.splice(i, 1); continue; }
      q.x += q.vx * dt; q.y += q.vy * dt; q.vy += 200 * dt;
    }
    if (game.flash > 0) game.flash = Math.max(0, game.flash - dt);
    gameDraw(lanes, now);
    if (game.on) game.raf = requestAnimationFrame(gameFrame);
  }

  function gameDrawInvader(g, x, y, size, frame, color, glow) {
    var rows = GAME_SPRITES[frame], px = size / 11, r, c;
    g.fillStyle = color;
    g.shadowColor = glow;
    g.shadowBlur = 8;
    for (r = 0; r < rows.length; r++) {
      for (c = 0; c < 11; c++) {
        if (rows[r].charAt(c) === "1") g.fillRect(Math.round(x - size / 2 + c * px), Math.round(y - 4 * px + r * px), Math.ceil(px), Math.ceil(px));
      }
    }
    g.shadowBlur = 0;
  }

  function gameDraw(lanes, now) {
    var cv = gameEl("play-game-canvas");
    if (!cv) return;
    var dpr = window.devicePixelRatio || 1, floor = game.floor;
    var w = Math.round(window.innerWidth * dpr), h = Math.round(Math.max(1, floor) * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    cv.style.height = Math.max(1, floor) + "px";
    var g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, window.innerWidth, floor);
    var accent = cssThemeRgba("--accent", 1), glow = cssThemeRgba("--glow", 1), text = cssThemeRgba("--text", 1);
    var frame = Math.floor(now / 380) % 2, i, b, l, s, q;
    // shield line along the top of the keys
    g.fillStyle = game.flash > 0 ? "rgba(232, 72, 64, " + (0.35 + 0.6 * game.flash / 0.35) + ")" : cssThemeRgba("--accent", 0.35);
    g.fillRect(0, floor - 2, window.innerWidth, 2);
    // shots
    for (i = 0; i < game.shots.length; i++) {
      s = game.shots[i];
      l = gameLane(s.note, lanes);
      if (!l) continue;
      g.shadowColor = glow; g.shadowBlur = 12;
      g.fillStyle = glow;
      g.fillRect(l.x - 2, s.y - 18, 4, 18);
      g.fillStyle = "#fff";
      g.fillRect(l.x - 1, s.y - 18, 2, 18);
      g.shadowBlur = 0;
    }
    // baddies with the key's note name beneath
    g.textAlign = "center";
    g.textBaseline = "top";
    for (i = 0; i < game.baddies.length; i++) {
      b = game.baddies[i];
      l = gameLane(b.note, lanes);
      if (!l) continue;
      var size = Math.max(18, Math.min(34, (l.black ? l.w * 1.6 : l.w) * 0.72));
      gameDrawInvader(g, l.x, b.y, size, frame, accent, glow);
      if (gameSet.labels === "hide") continue;
      g.font = "650 11px system-ui, sans-serif";
      g.fillStyle = "rgba(0, 0, 0, 0.6)";
      g.fillText(noteName(b.note), l.x + 1, b.y + size * 4 / 11 + 3);
      g.fillStyle = text;
      g.fillText(noteName(b.note), l.x, b.y + size * 4 / 11 + 2);
    }
    // bursts
    for (i = 0; i < game.parts.length; i++) {
      q = game.parts[i];
      var f = 1 - q.age / q.life;
      g.globalAlpha = f;
      g.fillStyle = i % 3 ? accent : glow;
      g.shadowColor = glow; g.shadowBlur = 6;
      g.fillRect(q.x - q.r, q.y - q.r, q.r * 2, q.r * 2);
    }
    g.shadowBlur = 0;
    g.globalAlpha = 1;
  }

  function bindGameUI() {
    var t = gameEl("play-game-toggle");
    if (t) t.addEventListener("click", function () { if (game.on) gameStop(false); else gameStart(); });
    var st = gameEl("play-game-stop");
    if (st) st.addEventListener("click", function () { gameStop(true); });
    var again = gameEl("play-game-again");
    if (again) again.addEventListener("click", function () { gameStart(); });
    var close = gameEl("play-game-close");
    if (close) close.addEventListener("click", function () { gameStop(true); });
    var list = gameEl("play-arcade-list");
    if (list) list.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-arcade-game]");
      if (btn && list.contains(btn)) arcadeTab(btn.getAttribute("data-arcade-game"));
    });
    [["play-game-labels", "labels"], ["play-game-shield-count", "shields"]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) {
        r.addEventListener("change", function () {
          if (!r.checked) return;
          gameSet[pair[1]] = pair[1] === "shields" ? +r.value : r.value;
          saveGameStore();
        });
      });
    });
    var ks = gameEl("play-game-key");
    if (ks) ks.addEventListener("change", function () { if (ks.value === "auto" || SIMON_KEYS[ks.value]) { gameSet.key = ks.value; saveGameStore(); } });
    var sl = gameEl("play-game-start-pace");
    if (sl) sl.addEventListener("input", function () { gameSet.startPace = gamePaceSetting(sl.value); saveGameStore(); syncGameSettingsUI(); });
    syncGameSettingsUI();
    arcadeTab("list");
    syncGameBest();
  }

  /* ---------- Arcade > Name that Note ----------
     A hidden target note sounds; the player plays it back on the keys. */
  var NTN_STORE_KEY = "aplus.ntn.v1";
  var NTN_TONE_MS = 550, NTN_NEXT_OK_MS = 750, NTN_REVEAL_MS = 900, NTN_NEXT_REVEAL_MS = 1100;
  var ntnSaved = (function () {
    try { var v = JSON.parse(localStorage.getItem(NTN_STORE_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch (e) { return {}; }
  })();
  var ntnBest = Math.max(0, parseInt(ntnSaved.best, 10) || 0);
  var ntnSet = {
    keys: ntnSaved.keys === "all" ? "all" : "white",
    octave: ntnSaved.octave === "any" ? "any" : "match",
    hints: ntnSaved.hints === "off" ? "off" : "hl",
    guesses: ntnSaved.guesses === "one" ? "one" : "unlimited"
  };
  var ntn = { on: false, target: null, prev: null, score: 0, streak: 0, lock: false, timers: [], tone: null, reveal: null, plays: 0 };

  function saveNtnStore() {
    try { localStorage.setItem(NTN_STORE_KEY, JSON.stringify({ best: ntnBest, keys: ntnSet.keys, octave: ntnSet.octave, hints: ntnSet.hints, guesses: ntnSet.guesses })); } catch (e) {}
  }
  function syncNtnUI() {
    var b = gameEl("play-ntn-best");
    if (b) b.textContent = String(ntnBest);
    var lb = gameEl("play-arcade-best-ntn");
    if (lb) lb.textContent = String(ntnBest);
    var t = gameEl("play-ntn-toggle");
    if (t) t.textContent = ntn.on ? "Stop" : "Start";
    [["play-ntn-keys", ntnSet.keys], ["play-ntn-octave", ntnSet.octave], ["play-ntn-hints", ntnSet.hints], ["play-ntn-guesses", ntnSet.guesses]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) { r.checked = r.value === pair[1]; });
    });
  }
  function syncNtnHud() {
    var s = gameEl("play-ntn-score"), k = gameEl("play-ntn-streak");
    if (s) s.textContent = String(ntn.score);
    if (k) k.textContent = "×" + ntn.streak;
  }
  function ntnFeedback(text, kind) {
    var f = gameEl("play-ntn-feedback");
    if (!f) return;
    f.textContent = text || "\u00a0";
    f.classList.toggle("is-right", kind === "right");
    f.classList.toggle("is-wrong", kind === "wrong");
  }
  function ntnLater(fn, ms) { ntn.timers.push(setTimeout(function () { if (ntn.on) fn(); }, ms)); }
  function ntnClearTimers() { ntn.timers.forEach(clearTimeout); ntn.timers = []; }

  // Sound the note through the active sound engine without lighting its key.
  function ntnSound(note) {
    if (note == null) return;
    ntn.plays += 1;
    if (nativePiano()) {
      nativeCall("noteOn", note, 90);
      ntn.tone = note;
      ntnLater(function () { nativeCall("noteOff", note); ntn.tone = null; }, NTN_TONE_MS);
      return;
    }
    if (!soundDataReady) {
      if (soundDataWait && soundDataWait.then) soundDataWait.then(function () { if (ntn.on && ntn.target === note) ntnSound(note); });
      return;
    }
    var ctx = ensureAudio();
    if (!ctx || ctx.state === "closed" || !audio.chain) return;
    var play = function () {
      if (!ntn.on || ctx.state !== "running") return;
      stopVoice(note, true);
      if (!(audio.voice === SAMPLE_VOICE_ID && startSampleVoice(ctx, audio.chain.input, note, 90, ctx.currentTime, true))) {
        startVoiceOn(ctx, audio.chain.input, note, 90, ctx.currentTime, soundProfile(), true);
      }
      ntn.tone = note;
      ntnLater(function () { if (ntn.tone === note) { stopVoice(note, false); ntn.tone = null; } }, NTN_TONE_MS);
    };
    if (ctx.state !== "running") { try { ctx.resume().then(play, function () {}); } catch (e) {} } else play();
  }
  function ntnSilence() {
    if (ntn.tone == null) return;
    if (nativePiano()) nativeCall("noteOff", ntn.tone); else stopVoice(ntn.tone, true);
    ntn.tone = null;
  }

  function ntnPool() {
    return gameLanes().filter(function (l) { return ntnSet.keys === "all" || !l.black; }).map(function (l) { return l.note; });
  }
  function ntnNext() {
    ntnClearReveal();
    var pool = ntnPool();
    if (!pool.length) pool = gameLanes().map(function (l) { return l.note; });
    if (!pool.length) return;
    var pick = pool;
    if (pool.length > 1 && ntn.prev != null) pick = pool.filter(function (n) { return n !== ntn.prev; });
    ntn.target = pick[Math.floor(Math.random() * pick.length)];
    ntn.prev = ntn.target;
    ntn.lock = false;
    ntnFeedback("");
    ntnSound(ntn.target);
  }
  function ntnReplay() { if (ntn.on && ntn.target != null && !ntn.lock) ntnSound(ntn.target); }

  function ntnClearReveal() {
    if (ntn.reveal != null) { var el = keyEl(ntn.reveal); if (el) el.classList.remove("ntn-reveal"); ntn.reveal = null; }
  }

  function ntnNoteOn(note) {
    if (!ntn || !ntn.on || ntn.lock || ntn.target == null) return;
    var target = ntn.target;
    var right = ntnSet.octave === "any" ? (note % 12 === target % 12) : (note === target);
    if (right) {
      ntn.lock = true;
      ntn.streak += 1;
      ntn.score += 10 * ntn.streak;
      if (ntn.score > ntnBest) { ntnBest = ntn.score; saveNtnStore(); }
      ntnFeedback(noteName(note) + " ✓", "right");
      syncNtnHud();
      ntnLater(ntnNext, NTN_NEXT_OK_MS);
      return;
    }
    ntn.streak = 0;
    syncNtnHud();
    if (ntnSet.guesses === "one") {
      ntn.lock = true;
      ntnFeedback("Was " + noteName(target), "wrong");
      var el = keyEl(target);
      if (el) { el.classList.add("ntn-reveal"); ntn.reveal = target; }
      ntnLater(ntnClearReveal, NTN_REVEAL_MS);
      ntnLater(ntnNext, NTN_NEXT_REVEAL_MS);
      return;
    }
    if (ntnSet.hints !== "hl") { ntnFeedback("Try again", "wrong"); return; }
    // Higher / Lower: against the target, or in Any-octave mode the nearest octave of its pitch class.
    var ref = target;
    if (ntnSet.octave === "any") {
      for (var n = target % 12; n <= 127; n += 12) if (Math.abs(n - note) < Math.abs(ref - note)) ref = n;
    }
    ntnFeedback(note < ref ? "Higher ↑" : "Lower ↓", "wrong");
  }

  function ntnStart() {
    if (play.playing) setPlaying(false);
    if (beats.playing) beatStop();
    gameStop(false);
    simonStop(false);
    ntnClearTimers();
    ntn.on = true;
    ntn.score = 0; ntn.streak = 0; ntn.prev = null; ntn.target = null; ntn.lock = false;
    setPlaySheet(false);
    gameEl("play-ntn-hud").hidden = false;
    gameEl("play-ntn-prompt").hidden = false;
    syncNtnHud();
    syncNtnUI();
    updatePlayChrome();
    drawHighway();
    ntnNext();
  }

  function ntnStop(reopen) {
    if (!ntn) return;
    if (ntn.on) {
      ntn.on = false;
      ntnClearTimers();
      ntnSilence();
      ntnClearReveal();
      ntn.target = null; ntn.lock = false;
      var hud = gameEl("play-ntn-hud"), pr = gameEl("play-ntn-prompt");
      if (hud) hud.hidden = true;
      if (pr) pr.hidden = true;
      ntnFeedback("");
      updatePlayChrome();
      drawHighway();
    }
    syncNtnUI();
    if (reopen) {
      setPlaySheet(true);
      openPlayPanel("arcade");
      arcadeTab("ntn");
    }
  }

  function bindNtnUI() {
    var t = gameEl("play-ntn-toggle");
    if (t) t.addEventListener("click", function () { if (ntn.on) ntnStop(false); else ntnStart(); });
    var st = gameEl("play-ntn-stop");
    if (st) st.addEventListener("click", function () { ntnStop(true); });
    ["play-ntn-replay", "play-ntn-replay-hud"].forEach(function (id) {
      var b = gameEl(id);
      if (b) b.addEventListener("click", ntnReplay);
    });
    [["play-ntn-keys", "keys"], ["play-ntn-octave", "octave"], ["play-ntn-hints", "hints"], ["play-ntn-guesses", "guesses"]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) {
        r.addEventListener("change", function () { if (r.checked) { ntnSet[pair[1]] = r.value; saveNtnStore(); } });
      });
    });
    syncNtnUI();
  }
  bindFountainUI();
  bindGameUI();
  bindNtnUI();

  /* ---------- Arcade > Simon Says ----------
     Simon plays a growing sequence from the chosen note pool; the player echoes it on the keys. */
  var SIMON_STORE_KEY = "aplus.simon.v1";
  var SIMON_KEYS = {
    c: [0, [0, 2, 4, 5, 7, 9, 11]], g: [7, [7, 9, 11, 0, 2, 4, 6]], d: [2, [2, 4, 6, 7, 9, 11, 1]],
    a: [9, [9, 11, 1, 2, 4, 6, 8]], e: [4, [4, 6, 8, 9, 11, 1, 3]], f: [5, [5, 7, 9, 10, 0, 2, 4]],
    bb: [10, [10, 0, 2, 3, 5, 7, 9]], eb: [3, [3, 5, 7, 8, 10, 0, 2]],
    am: [9, [9, 11, 0, 2, 4, 5, 7]], em: [4, [4, 6, 7, 9, 11, 0, 2]], dm: [2, [2, 4, 5, 7, 9, 10, 0]],
    chromatic: [0, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]
  };
  var simonSaved = (function () {
    try { var v = JSON.parse(localStorage.getItem(SIMON_STORE_KEY) || "{}"); return v && typeof v === "object" ? v : {}; } catch (e) { return {}; }
  })();
  function simonPick(v, allowed, dflt) { return allowed.indexOf(v) >= 0 ? v : dflt; }
  var simonBest = Math.max(0, parseInt(simonSaved.best, 10) || 0);
  var simonSet = {
    hands: simonPick(simonSaved.hands, ["right", "left", "both"], "right"),
    range: simonPick(simonSaved.range, ["five", "octave", "visible"], "five"),
    key: simonPick(simonSaved.key, Object.keys(SIMON_KEYS), "c"),
    show: simonSaved.show === "ear" ? "ear" : "on",
    tempo: (function () { var t = parseInt(simonSaved.tempo, 10); return t >= 60 && t <= 160 ? Math.round(t / 10) * 10 : 100; })(),
    miss: simonSaved.miss === "retry" ? "retry" : "over"
  };
  var simon = { on: false, phase: "idle", seq: [], step: 0, round: 0, pool: [], timers: [], lit: [], tone: null };

  function saveSimonStore() {
    try { localStorage.setItem(SIMON_STORE_KEY, JSON.stringify({ best: simonBest, hands: simonSet.hands, range: simonSet.range, key: simonSet.key, show: simonSet.show, tempo: simonSet.tempo, miss: simonSet.miss })); } catch (e) {}
  }
  function syncSimonUI() {
    if (!simonSet) return;
    var b = gameEl("play-simon-best");
    if (b) b.textContent = String(simonBest);
    var lb = gameEl("play-arcade-best-simon");
    if (lb) lb.textContent = String(simonBest);
    var hb = gameEl("play-simon-hud-best");
    if (hb) hb.textContent = String(simonBest);
    [["play-simon-hands", simonSet.hands], ["play-simon-range", simonSet.range], ["play-simon-show", simonSet.show], ["play-simon-miss", simonSet.miss]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) { r.checked = r.value === pair[1]; });
    });
    var sel = gameEl("play-simon-key");
    if (sel) sel.value = simonSet.key;
    var sl = gameEl("play-simon-tempo");
    if (sl) { sl.value = String(simonSet.tempo); sl.setAttribute("aria-valuetext", simonSet.tempo + " BPM"); }
    var out = gameEl("play-simon-tempo-out");
    if (out) out.textContent = simonSet.tempo + " BPM";
  }
  function syncSimonHud() {
    var r = gameEl("play-simon-round");
    if (r) r.textContent = String(Math.max(1, simon.round));
    var hb = gameEl("play-simon-hud-best");
    if (hb) hb.textContent = String(simonBest);
  }

  // Visible keys on screen, low to high (same test Space Invaders uses for lanes).
  function simonVisible() {
    var sc = document.getElementById("kb-scroll"), view = sc ? sc.getBoundingClientRect() : { left: 0, right: window.innerWidth };
    var out = [];
    els.keyboard.querySelectorAll(".key[data-note]").forEach(function (el) {
      if (el.classList.contains("key-silhouette") || el.getAttribute("aria-hidden") === "true") return;
      var r = el.getBoundingClientRect();
      if (!r.width || r.right <= view.left + 1 || r.left >= view.right - 1) return;
      out.push(+el.dataset.note);
    });
    return out.filter(function (n, i) { return out.indexOf(n) === i; }).sort(function (a, b) { return a - b; });
  }
  // The run of consecutive scale degrees from the tonic: 5 for 5-Finger, 8 for Octave
  // (Chromatic: 5 or 13 consecutive semitones from C).
  function simonRun(keyId, count, tonic) {
    var sc = SIMON_KEYS[keyId][1], out = [tonic], n = tonic, guard = 0;
    while (out.length < count && guard++ < 40) {
      n += 1;
      if (sc.indexOf(n % 12) >= 0) out.push(n);
    }
    return out;
  }
  // Octave of the tonic nearest to preferOct (tonic in octave preferOct) whose run keeps the most notes visible.
  function simonPlace(keyId, count, preferOct, vis) {
    var tonicPc = SIMON_KEYS[keyId][0], lo = vis[0], hi = vis[vis.length - 1], best = null;
    for (var oct = 0; oct <= 9; oct++) {
      var tonic = 12 * (oct + 1) + tonicPc;
      var run = simonRun(keyId, count, tonic);
      if (run[run.length - 1] < lo - 12 || tonic > hi + 12) continue;
      var inside = run.filter(function (n) { return n >= lo && n <= hi; }).length;
      var dist = Math.abs(oct - preferOct);
      if (!best || inside > best.inside || (inside === best.inside && dist < best.dist)) best = { run: run, inside: inside, dist: dist };
    }
    return best ? best.run : [];
  }
  function simonPool() {
    var vis = simonVisible();
    if (!vis.length) return [];
    var lo = vis[0], hi = vis[vis.length - 1], keySet = SIMON_KEYS[simonSet.key][1];
    var inKey = vis.filter(function (n) { return keySet.indexOf(n % 12) >= 0; });
    var hands = simonSet.hands, pool;
    if (simonSet.range === "visible") {
      var mid = (lo + hi) / 2;
      if (hands === "right") pool = inKey.filter(function (n) { return n >= mid; });
      else if (hands === "left") pool = inKey.filter(function (n) { return n <= mid; });
      else pool = inKey;
    } else {
      var count = simonSet.range === "octave" ? (simonSet.key === "chromatic" ? 13 : 8) : 5;
      var right = simonPlace(simonSet.key, count, 4, vis);
      // Left sits an octave below Right; on a keyboard about one octave wide it falls back to the Right position.
      var leftTonic = right.length ? right[0] - 12 : null;
      var leftRun = leftTonic != null ? simonRun(simonSet.key, count, leftTonic) : [];
      // Left only when its whole position is on the visible keyboard; otherwise fall back to the Right position.
      var left = leftRun.length && leftRun[0] >= lo && leftRun[leftRun.length - 1] <= hi ? leftRun : right;
      var pick = hands === "right" ? right : hands === "left" ? left : right.concat(left);
      pool = pick.filter(function (n, i) { return pick.indexOf(n) === i && n >= lo && n <= hi; }).sort(function (a, b) { return a - b; });
    }
    if (pool.length < 2) pool = inKey;
    if (pool.length < 2) pool = vis;
    return pool;
  }

  function simonLater(fn, ms) { simon.timers.push(setTimeout(function () { if (simon.on) fn(); }, ms)); }
  function simonClearTimers() { simon.timers.forEach(clearTimeout); simon.timers = []; }
  function simonUnlight() {
    simon.lit.forEach(function (n) { var el = keyEl(n); if (el) el.classList.remove("simon-lit"); });
    simon.lit = [];
  }
  function simonLight(note) {
    var el = keyEl(note);
    if (el) { el.classList.add("simon-lit"); simon.lit.push(note); }
  }
  function simonMsg(text) { var m = gameEl("play-simon-msg"); if (m) m.textContent = text; }
  function simonStepText(text) { var s = gameEl("play-simon-step"); if (s) s.textContent = text; }
  function simonFeedback(text, kind) {
    var f = gameEl("play-simon-feedback");
    if (!f) return;
    f.textContent = text || "\u00a0";
    f.classList.toggle("is-right", kind === "right");
    f.classList.toggle("is-wrong", kind === "wrong");
  }
  // Sound a Simon note through the active sound engine (even if Sound is off), like Name that Note.
  function simonToneOn(note) {
    simonSilence();
    if (nativePiano()) { nativeCall("noteOn", note, 90); simon.tone = note; return; }
    if (!soundDataReady) return;
    var ctx = ensureAudio();
    if (!ctx || ctx.state === "closed" || !audio.chain) return;
    var play = function () {
      if (!simon.on || ctx.state !== "running") return;
      stopVoice(note, true);
      if (!(audio.voice === SAMPLE_VOICE_ID && startSampleVoice(ctx, audio.chain.input, note, 90, ctx.currentTime, true))) {
        startVoiceOn(ctx, audio.chain.input, note, 90, ctx.currentTime, soundProfile(), true);
      }
      simon.tone = note;
    };
    if (ctx.state !== "running") { try { ctx.resume().then(play, function () {}); } catch (e) {} } else play();
  }
  function simonSilence() {
    if (simon.tone == null) return;
    if (nativePiano()) nativeCall("noteOff", simon.tone); else stopVoice(simon.tone, false);
    simon.tone = null;
  }

  // Simon plays the sequence at the chosen tempo, then hands over to the player.
  function simonPlaySeq() {
    simonClearTimers();
    simonUnlight();
    simon.phase = "playing";
    simon.step = 0;
    var beat = 60000 / simonSet.tempo, on = Math.min(550, beat * 0.65), show = simonSet.show === "on";
    simonMsg(show ? "Watch\u2026" : "Listen\u2026");
    simonStepText("");
    simonFeedback("");
    syncSimonHud();
    simon.seq.forEach(function (note, i) {
      simonLater(function () {
        simonToneOn(note);
        if (show) { simonUnlight(); simonLight(note); }
        simonLater(function () { simonSilence(); if (show) simonUnlight(); }, on);
      }, 500 + i * beat);
    });
    simonLater(function () {
      simon.phase = "input";
      simon.step = 0;
      simonMsg("Your turn");
      simonStepText("0 / " + simon.seq.length);
    }, 500 + simon.seq.length * beat);
  }
  function simonAppend() {
    var pool = simon.pool;
    simon.seq.push(pool[Math.floor(Math.random() * pool.length)]);
    simon.round = simon.seq.length;
  }
  function simonCleared() {
    simon.phase = "playing";
    if (simon.seq.length > simonBest) { simonBest = simon.seq.length; saveSimonStore(); }
    syncSimonUI();
    syncSimonHud();
    simonStepText(simon.seq.length + " / " + simon.seq.length);
    simonFeedback("Nice! \u2713", "right");
    simonLater(function () { simonAppend(); simonPlaySeq(); }, 900);
  }
  function simonGameOver(expected) {
    simon.phase = "gameover";
    var cleared = simon.seq.length - 1;
    simonFeedback("Was " + noteName(expected), "wrong");
    if (simonSet.show === "on") simonLight(expected);
    simonLater(function () {
      simonUnlight();
      var pr = gameEl("play-simon-prompt");
      if (pr) pr.hidden = true;
      var c = gameEl("play-simon-over-cleared"), b = gameEl("play-simon-over-best");
      if (c) c.textContent = String(cleared);
      if (b) b.textContent = String(simonBest);
      var card = gameEl("play-simon-over");
      if (card) card.hidden = false;
    }, 1200);
  }
  function simonNoteOn(note) {
    if (!simon || !simon.on || simon.phase !== "input") return;
    var expected = simon.seq[simon.step];
    if (note === expected) {
      simon.step += 1;
      simonStepText(simon.step + " / " + simon.seq.length);
      simonFeedback("");
      if (simon.step >= simon.seq.length) simonCleared();
      return;
    }
    if (simonSet.miss === "retry") {
      simon.phase = "playing";
      simon.step = 0;
      simonMsg("Your turn");
      simonStepText("0 / " + simon.seq.length);
      simonFeedback("Try again \u2014 " + (simonSet.show === "on" ? "watch" : "listen"), "wrong");
      simonLater(simonPlaySeq, 1200);
      return;
    }
    simon.phase = "playing";
    simonGameOver(expected);
  }
  function simonStart() {
    if (play.playing) setPlaying(false);
    if (beats.playing) beatStop();
    gameStop(false);
    ntnStop(false);
    simonStop(false);
    simon.on = true;
    simon.seq = []; simon.step = 0; simon.round = 1;
    simon.pool = simonPool();
    setPlaySheet(false);
    gameEl("play-simon-hud").hidden = false;
    gameEl("play-simon-prompt").hidden = false;
    syncSimonHud();
    updatePlayChrome();
    drawHighway();
    simonAppend();
    simonPlaySeq();
  }
  function simonStop(reopen) {
    if (!simon) return;
    if (simon.on) {
      simon.on = false;
      simon.phase = "idle";
      simonClearTimers();
      simonSilence();
      simonUnlight();
      simon.seq = []; simon.step = 0;
      var hud = gameEl("play-simon-hud"), pr = gameEl("play-simon-prompt"), card = gameEl("play-simon-over");
      if (hud) hud.hidden = true;
      if (pr) pr.hidden = true;
      if (card) card.hidden = true;
      simonFeedback("");
      updatePlayChrome();
      drawHighway();
    }
    syncSimonUI();
    if (reopen) {
      setPlaySheet(true);
      openPlayPanel("arcade");
      arcadeTab("simon");
    }
  }
  function bindSimonUI() {
    var t = gameEl("play-simon-toggle");
    if (t) t.addEventListener("click", simonStart);
    var st = gameEl("play-simon-stop");
    if (st) st.addEventListener("click", function () { simonStop(true); });
    var again = gameEl("play-simon-again");
    if (again) again.addEventListener("click", simonStart);
    var set = gameEl("play-simon-settings");
    if (set) set.addEventListener("click", function () { simonStop(true); });
    [["play-simon-hands", "hands"], ["play-simon-range", "range"], ["play-simon-show", "show"], ["play-simon-miss", "miss"]].forEach(function (pair) {
      Array.prototype.forEach.call(document.querySelectorAll('input[name="' + pair[0] + '"]'), function (r) {
        r.addEventListener("change", function () { if (r.checked) { simonSet[pair[1]] = r.value; saveSimonStore(); } });
      });
    });
    var sel = gameEl("play-simon-key");
    if (sel) sel.addEventListener("change", function () { if (SIMON_KEYS[sel.value]) { simonSet.key = sel.value; saveSimonStore(); } });
    var sl = gameEl("play-simon-tempo");
    if (sl) sl.addEventListener("input", function () { simonSet.tempo = Math.max(60, Math.min(160, Math.round((+sl.value || 100) / 10) * 10)); saveSimonStore(); syncSimonUI(); });
    syncSimonUI();
  }

  bindSimonUI();

  /* ---------- Sounds > Mic Monitor ----------
     Live microphone passthrough: mic stream -> gain -> speakers. Always Off on page load. */
  var MIC_STORE_KEY = "aplus.mic.v1";
  var micVolume = (function () {
    try { var v = JSON.parse(localStorage.getItem(MIC_STORE_KEY) || "{}"); var n = parseInt(v && v.volume, 10); return n >= 0 && n <= 100 ? n : 80; } catch (e) { return 80; }
  })();
  var mic = { on: false, want: false, pending: false, stream: null, source: null, gain: null, error: "" };

  function saveMicStore() { try { localStorage.setItem(MIC_STORE_KEY, JSON.stringify({ volume: micVolume })); } catch (e) {} }
  function micStatusText() {
    if (mic.error) return mic.error;
    if (!mic.on) return "Use headphones to avoid feedback.";
    var tr = mic.stream && mic.stream.getAudioTracks()[0];
    var label = tr && tr.label ? tr.label.trim() : "";
    return label ? "Live \u2014 " + label : "Live";
  }
  function syncMicUI() {
    Array.prototype.forEach.call(document.querySelectorAll('input[name="play-mic"]'), function (r) { r.checked = (r.value === "on") === mic.on; });
    var sl = document.getElementById("play-mic-volume");
    if (sl) { sl.value = String(micVolume); sl.setAttribute("aria-valuetext", micVolume + "%"); }
    var out = document.getElementById("play-mic-volume-out");
    if (out) out.textContent = micVolume + "%";
    var st = document.getElementById("play-mic-status");
    if (st) st.textContent = micStatusText();
  }
  function micRelease() {
    if (mic.source) { try { mic.source.disconnect(); } catch (e) {} mic.source = null; }
    if (mic.gain) { try { mic.gain.disconnect(); } catch (e) {} mic.gain = null; }
    if (mic.stream) {
      mic.stream.getTracks().forEach(function (tr) { tr.onended = null; });
      stopStreamTracks(mic.stream);
      mic.stream = null;
    }
    mic.on = false;
  }
  // Reuse the app's AudioContext; create it the same way if sound hasn't started yet.
  function micContext() {
    if (audio.ctx) return audio.ctx;
    var ctx = ensureAudio();
    if (ctx) return ctx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { audio.ctx = new AC({ latencyHint: "interactive" }); } catch (e) { try { audio.ctx = new AC(); } catch (e2) { return null; } }
    return audio.ctx;
  }
  function micErrorText(err) {
    var name = err && err.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") return "Mic permission denied.";
    if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") return "No microphone found.";
    return "Couldn't start the microphone.";
  }
  function micStart() {
    mic.error = "";
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      mic.error = window.isSecureContext === false ? "Mic monitor needs HTTPS or localhost." : "No microphone found.";
      syncMicUI();
      return;
    }
    mic.want = true;
    mic.pending = true;
    syncMicUI();
    navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }).then(function (stream) {
      mic.pending = false;
      // Turned Off (or restarted) while the permission prompt or device was pending: release and don't connect.
      if (!mic.want) { stopStreamTracks(stream); return; }
      var ctx = micContext();
      if (!ctx) { stopStreamTracks(stream); mic.want = false; mic.error = "Couldn't start the microphone."; syncMicUI(); return; }
      try {
        mic.stream = stream;
        mic.source = ctx.createMediaStreamSource(stream);
        mic.gain = ctx.createGain();
        mic.gain.gain.value = micVolume / 100;
        mic.source.connect(mic.gain);
        mic.gain.connect(ctx.destination);
      } catch (e) {
        micRelease(); mic.want = false; mic.error = "Couldn't start the microphone."; syncMicUI(); return;
      }
      stream.getAudioTracks().forEach(function (tr) {
        tr.onended = function () { if (mic.stream === stream) { mic.want = false; micRelease(); syncMicUI(); } };
      });
      mic.on = true;
      if (ctx.state !== "running") { try { ctx.resume().then(function () {}, function () {}); } catch (e) {} }
      syncMicUI();
    }, function (err) {
      mic.pending = false;
      if (!mic.want) return;
      mic.want = false;
      mic.error = micErrorText(err);
      syncMicUI();
    });
  }
  function micStop() {
    mic.want = false;
    mic.error = "";
    micRelease();
    syncMicUI();
  }
  function micSetEnabled(on) {
    if (on) { if (!mic.on && !mic.pending) micStart(); else mic.want = true; }
    else micStop();
  }
  function micSetVolume(v) {
    v = Math.round(+v);
    if (!(v >= 0 && v <= 100)) return;
    micVolume = v;
    saveMicStore();
    if (mic.gain && audio.ctx) { try { mic.gain.gain.setTargetAtTime(micVolume / 100, audio.ctx.currentTime, 0.015); } catch (e) { mic.gain.gain.value = micVolume / 100; } }
    syncMicUI();
  }
  function bindMicUI() {
    Array.prototype.forEach.call(document.querySelectorAll('input[name="play-mic"]'), function (r) {
      r.addEventListener("change", function () { if (r.checked) micSetEnabled(r.value === "on"); });
    });
    var sl = document.getElementById("play-mic-volume");
    if (sl) sl.addEventListener("input", function () { micSetVolume(sl.value); });
    syncMicUI();
  }
  bindMicUI();
})();
