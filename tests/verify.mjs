import puppeteer from "puppeteer-core";
import fs from "fs";
import path from "path";
import http from "http";
import { fileURLToPath } from "url";
import { runSongsChecks } from "./songs-catalog.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = process.env.VERIFY_OUT || path.join(ROOT, "screens");
fs.mkdirSync(OUT_DIR, { recursive: true });
const chromePath = process.env.CHROME || "/usr/bin/google-chrome";

const results = { ok: true, checks: [], errors: [] };
const jsErrors = [];

function check(name, cond, detail) {
  const item = { name, pass: !!cond, detail: detail ?? "" };
  results.checks.push(item);
  if (!cond) results.ok = false;
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (detail ? " — " + detail : ""));
}

// Runs one part of the suite. A crash is recorded as a failure and the next part still runs.
async function section(name, run) {
  try {
    await run();
  } catch (e) {
    results.errors.push(name + ": " + String(e.stack || e));
    check("section finished: " + name, false, String(e.message || e).split("\n")[0]);
    console.error(e);
  }
}

// Serves the app from the repo root on a free port. Set VERIFY_URL to test a copy that is already being served.
const MIME = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json",
  ".mid": "audio/midi", ".musicxml": "application/xml" };
function serveApp() {
  const server = http.createServer((req, res) => {
    let name;
    try { name = decodeURIComponent(req.url.split(/[?#]/)[0]); } catch (e) { res.writeHead(400).end(); return; }
    const file = path.join(ROOT, name.endsWith("/") ? name + "index.html" : name);
    if (!file.startsWith(path.join(ROOT, path.sep))) { res.writeHead(403).end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function ignoreConsoleError(text) {
  return /favicon\.ico/.test(text);
}

async function shot(page, name, w, h) {
  await page.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await new Promise((r) => setTimeout(r, 250));
  const dest = path.join(OUT_DIR, name);
  await page.screenshot({ path: dest, fullPage: false, type: "png" });
  const st = fs.statSync(dest);
  console.log("SHOT  " + dest + "  (" + st.size + " bytes, " + w + "x" + h + ")");
  return dest;
}

async function layoutInfo(page) {
  return page.evaluate(() => {
    const kb = document.getElementById("keyboard");
    const scroll = document.getElementById("kb-scroll");
    const blacks = kb.querySelectorAll(".key.black");
    const whites = kb.querySelectorAll(".key.white");
    const br = kb.getBoundingClientRect();
    const sr = scroll.getBoundingClientRect();
    const sampleBlack = blacks[0] ? blacks[0].getBoundingClientRect() : null;
    const sampleWhite = whites[0] ? whites[0].getBoundingClientRect() : null;
    return {
      kb: { w: br.width, h: br.height },
      scroll: { w: sr.width, h: sr.height },
      whiteCount: whites.length,
      blackCount: blacks.length,
      whiteH: sampleWhite ? sampleWhite.height : 0,
      blackH: sampleBlack ? sampleBlack.height : 0,
      blackW: sampleBlack ? sampleBlack.width : 0,
    };
  });
}

async function openPlaySheet(page, tab) {
  await page.evaluate((tab) => {
    if (window.__pfTest && window.__pfTest.play) {
      window.__pfTest.play.setSheet(true);
      if (tab) window.__pfTest.play.sheetTab(tab);
    }
  }, tab || null);
}

// Display view tabs: Theme (default) | Keyboard | Notes.
async function openDisplayTab(page, name) {
  await page.evaluate((name) => { const b = document.getElementById("play-display-tab-" + name); if (b) b.click(); }, name);
}

const server = process.env.VERIFY_URL ? null : await serveApp();
const URL = process.env.VERIFY_URL || "http://127.0.0.1:" + server.address().port + "/";

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: "new",
  args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
  defaultViewport: { width: 412, height: 915, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
});

try {
  const page = await browser.newPage();
  page.on("pageerror", (err) => {
    jsErrors.push(String(err));
    console.error("PAGEERROR", err);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const t = msg.text();
      if (ignoreConsoleError(t)) return;
      jsErrors.push("console.error: " + t);
      console.error("CONSOLEERROR", t);
    }
  });

  await page.evaluateOnNewDocument(() => { try { localStorage.removeItem("aplus.pane.v1"); localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.color.v1"); } catch (e) {} });
  const resp = await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
  await new Promise((r) => setTimeout(r, 200));
  check("page HTTP status", resp && resp.ok(), resp ? String(resp.status()) : "no response");
  check("title", (await page.title()) === "A+Piano — MIDI Input Test", await page.title());

  const hasHook = await page.evaluate(() => typeof window.__pfTest?.feed === "function");
  check("__pfTest.feed exposed", hasHook);
  await page.waitForFunction(() => window.__pfTest && window.__pfTest.sound && typeof window.__pfTest.sound.ready === "function", { timeout: 10000 });
  const soundReady = await page.evaluate(() => window.__pfTest.sound.ready().then(() => window.__pfTest.sound.loaded(), (e) => ({ error: String(e) })));
  check("sound data loaded from data/sound.json before tests use the synth",
    soundReady === true, JSON.stringify(soundReady));

  const boot = await page.evaluate(() => window.__pfTest.getState());
  check("secure context on localhost", boot.secureContext === true);
  check("midiSupported flag is boolean", typeof boot.midiSupported === "boolean", String(boot.midiSupported));
  check("default visible range C3-C5 (48-72)", boot.visibleLow === 48 && boot.visibleHigh === 72,
    JSON.stringify({ low: boot.visibleLow, high: boot.visibleHigh }));
  const playRange = await page.evaluate(() => {
    const st = window.__pfTest.play.state();
    return { low: st.rangeLow, high: st.rangeHigh, keys: document.querySelectorAll("#keyboard .key").length };
  });
  check("Play piano shows the song's keys (Mary, default Octaves C4-C5, 13 keys)",
    playRange.low === 60 && playRange.high === 72 && playRange.keys === 13,
    JSON.stringify(playRange));

  const playChrome = await page.evaluate(() => {
    const hid = (el) => !el || getComputedStyle(el).display === "none" || el.getBoundingClientRect().height === 0;
    const kb = document.getElementById("kb-scroll");
    const r = kb.getBoundingClientRect();
    return {
      playMode: document.body.classList.contains("mode-play"),
      barHidden: hid(document.querySelector(".kb-bar")),
      headerHidden: hid(document.querySelector(".top")),
      statusHidden: hid(document.querySelector(".status-wrap")),
      handlesHidden: hid(document.getElementById("key-height")) && hid(document.getElementById("key-face")),
      noToTest: !document.getElementById("play-to-test"),
      pianoTop: Math.round(r.top),
      pianoBottom: Math.round(r.bottom),
      pianoH: Math.round(r.height),
      vh: window.innerHeight
    };
  });
  check("Play is the default view: Test chrome and handles are hidden, and the piano sits at the bottom",
    playChrome.playMode && playChrome.barHidden && playChrome.headerHidden && playChrome.statusHidden
      && playChrome.handlesHidden && playChrome.noToTest
      && playChrome.pianoH > 80 && playChrome.pianoBottom >= playChrome.vh - 16
      && playChrome.pianoTop > playChrome.vh * 0.4,
    JSON.stringify(playChrome));
  await section("glide", async () => {
    const pGlide = await browser.newPage();
    pGlide.on("pageerror", (err) => jsErrors.push(String(err)));
    await pGlide.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await pGlide.waitForFunction(() => window.__pfTest && document.querySelector('#keyboard .key[data-note="60"]') && document.querySelector('#keyboard .key[data-note="64"]'), { timeout: 8000 });
    const glideUnit = await pGlide.evaluate(() => {
      const G = window.__pfTest.play.glideBetween;
      return {
        cToE: G(60, 64, false),
        eToC: G(64, 60, false),
        cToG: G(60, 67, false),
        csToFs: G(61, 66, true),
        cToEBlack: G(60, 64, true),
        same: G(60, 60, false)
      };
    });
    check("glide fills skipped same-color keys in the slide direction",
      JSON.stringify(glideUnit.cToE) === "[62]"
        && JSON.stringify(glideUnit.eToC) === "[62]"
        && JSON.stringify(glideUnit.cToG) === "[62,64,65]"
        && JSON.stringify(glideUnit.csToFs) === "[63]"
        && JSON.stringify(glideUnit.cToEBlack) === "[61,63]"
        && JSON.stringify(glideUnit.same) === "[]",
      JSON.stringify(glideUnit));
    const slide = await pGlide.evaluate(() => {
      const key = (n) => document.querySelector('#keyboard .key[data-note="' + n + '"]');
      const mid = (n) => {
        const r = key(n).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height * 0.7 };
      };
      const evsOf = () => window.__pfTest.getState().log
        .filter((r) => r.source === "touch" || r.source === "glide")
        .map((r) => ({ src: r.source, ev: r.parts[0], note: parseInt((r.parts[1].match(/\((\d+)\)/) || [])[1], 10) }));
      const heldOf = () => {
        const h = window.__pfTest.getState().held;
        const o = {};
        Object.keys(h).forEach((n) => { o[n] = h[n].sources.slice(); });
        return o;
      };
      const a = mid(60), b = mid(64), c = mid(61), d = mid(66);
      const k0 = key(60);
      const ptr = (type, x, y, id) => new PointerEvent(type, { bubbles: true, button: 0, pointerId: id, clientX: x, clientY: y, pointerType: "touch" });
      k0.dispatchEvent(ptr("pointerdown", a.x, a.y, 21));
      const afterDown = { last: window.__pfTest.getState().last && window.__pfTest.getState().last.note, held: heldOf() };
      k0.dispatchEvent(ptr("pointermove", b.x, b.y, 21));
      const afterWhite = { last: window.__pfTest.getState().last && window.__pfTest.getState().last.note, held: heldOf(), evs: evsOf(),
        seenLow: window.__pfTest.getState().seenLow, seenHigh: window.__pfTest.getState().seenHigh };
      k0.dispatchEvent(ptr("pointerup", b.x, b.y, 21));
      const kBlack = key(61);
      kBlack.dispatchEvent(ptr("pointerdown", c.x, c.y, 22));
      kBlack.dispatchEvent(ptr("pointermove", b.x, b.y, 22)); // white E — should be ignored
      const afterIgnoreWhite = heldOf();
      kBlack.dispatchEvent(ptr("pointermove", d.x, d.y, 22));
      const afterBlack = { held: heldOf(), evs: evsOf() };
      kBlack.dispatchEvent(ptr("pointerup", d.x, d.y, 22));
      return { afterDown, afterWhite, afterIgnoreWhite, afterBlack, afterUp: heldOf() };
    });
    const whiteHeld = Object.keys(slide.afterWhite.held).map(Number).sort((a, b) => a - b);
    const whiteHas62 = !!slide.afterWhite.held["62"] && slide.afterWhite.held["62"].includes("glide");
    const whiteHas64 = !!slide.afterWhite.held["64"] && slide.afterWhite.held["64"].includes("glide");
    const whiteSeq = slide.afterWhite.evs.map((e) => e.src + ":" + (e.ev === "Note on" ? "on" : "off") + ":" + e.note);
    check("a white-key slide plays skipped white keys and keeps the starting color",
      slide.afterDown.last === 60 && slide.afterDown.held["60"] && slide.afterDown.held["60"].includes("touch")
        && slide.afterWhite.last === 60 && slide.afterWhite.seenLow === 60 && slide.afterWhite.seenHigh === 60
        && whiteHas62 && whiteHas64 && !slide.afterWhite.held["61"] && !slide.afterWhite.held["63"]
        && whiteSeq.join(",") === "touch:on:60,touch:off:60,glide:on:62,glide:on:64",
      JSON.stringify({ slide, whiteHeld, whiteSeq }));
    const ignoreHeld = Object.keys(slide.afterIgnoreWhite).map(Number).sort((a, b) => a - b);
    const blackHeld = Object.keys(slide.afterBlack.held).map(Number).sort((a, b) => a - b);
    check("a black-key slide ignores white keys and fills skipped black keys",
      JSON.stringify(ignoreHeld) === "[61]" && slide.afterIgnoreWhite["61"].includes("touch")
        && !!slide.afterBlack.held["63"] && slide.afterBlack.held["63"].includes("glide")
        && !!slide.afterBlack.held["66"] && slide.afterBlack.held["66"].includes("glide")
        && !slide.afterBlack.held["64"] && !slide.afterBlack.held["62"]
        && Object.keys(slide.afterUp).length === 0,
      JSON.stringify({ ignoreHeld, blackHeld, afterUp: slide.afterUp }));

    await pGlide.evaluate(() => window.__pfTest.play.sheetTab("music"));
    await pGlide.evaluate(() => {
      const t = document.getElementById("play-tempo");
      t.value = 150;
      t.dispatchEvent(new Event("input"));
      document.getElementById("play-toggle").click();
    });
    await pGlide.waitForFunction(() => {
      const s = window.__pfTest.play.state();
      return s.playing === true && s.wait === true && s.beat >= 0;
    }, { timeout: 8000 });
    const waitSlide = await pGlide.evaluate(() => {
      const key = (n) => document.querySelector('#keyboard .key[data-note="' + n + '"]');
      const mid = (n) => {
        const r = key(n).getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height * 0.7 };
      };
      const ptr = (type, x, y, id) => new PointerEvent(type, { bubbles: true, button: 0, pointerId: id, clientX: x, clientY: y, pointerType: "touch" });
      const before = window.__pfTest.play.state().step;
      const a = mid(60), b = mid(64);
      const k0 = key(60);
      k0.dispatchEvent(ptr("pointerdown", a.x, a.y, 23));
      k0.dispatchEvent(ptr("pointermove", b.x, b.y, 23));
      k0.dispatchEvent(ptr("pointerup", b.x, b.y, 23));
      const afterSlide = window.__pfTest.play.state().step;
      const k1 = key(64);
      const c = mid(64);
      k1.dispatchEvent(ptr("pointerdown", c.x, c.y, 24));
      k1.dispatchEvent(ptr("pointerup", c.x, c.y, 24));
      return { before, afterSlide, afterTap: window.__pfTest.play.state().step, next: window.__pfTest.play.state().next };
    });
    check("Wait for me does not advance on slide notes, but the initial tap still does",
      waitSlide.before === 0 && waitSlide.afterSlide === 0 && waitSlide.afterTap === 1,
      JSON.stringify(waitSlide));
    await pGlide.close();
  });
  await section("saved Test tab", async () => {
    const pSaved = await browser.newPage();
    pSaved.on("pageerror", (err) => jsErrors.push(String(err)));
    await pSaved.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("aplus.playsheet.tab.v2", "test");
        localStorage.setItem("aplus.mode.v1", "keyboard");
      } catch (e) {}
    });
    await pSaved.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    const vis = (page) => page.evaluate(() => {
      const shown = (el) => !!(el && !el.hidden && el.getBoundingClientRect().height > 0 && getComputedStyle(el).display !== "none");
      const st = window.__pfTest.play.state();
      const menu = document.getElementById("play-menu");
      const items = menu ? [...menu.querySelectorAll("button")].map((b) => b.textContent.trim()) : [];
      return {
        playMode: document.body.classList.contains("mode-play"),
        sheetOpen: st.sheetOpen,
        tab: st.sheetTab,
        menu: shown(menu),
        items,
        music: shown(document.getElementById("play-panel-music")),
        test: shown(document.getElementById("play-panel-test")),
        play: shown(document.getElementById("play-toggle")),
        back: shown(document.getElementById("play-menu-back")),
        saved: localStorage.getItem("aplus.playsheet.tab.v2")
      };
    });
    const savedBoot = await vis(pSaved);
    check("a fresh load with a previously saved Test tab still opens the main menu list",
      savedBoot.playMode === true && savedBoot.sheetOpen === true && savedBoot.tab === "menu"
        && savedBoot.menu === true && savedBoot.music === false && savedBoot.test === false
        && savedBoot.play === false && savedBoot.back === false
        && savedBoot.items.join(",") === "Songs,Jam,Arcade,Display,Sounds,Connection"
        && savedBoot.saved === null,
      JSON.stringify(savedBoot));
    await pSaved.click("#play-menu-test");
    const opened = await vis(pSaved);
    check("choosing Connection from the list opens the Connection panel with a Back control",
      opened.tab === "test" && opened.test === true && opened.menu === false && opened.back === true,
      JSON.stringify(opened));
    await pSaved.click("#play-menu-back");
    const afterBack = await vis(pSaved);
    check("Back from a panel returns to the main menu list",
      afterBack.tab === "menu" && afterBack.menu === true && afterBack.test === false && afterBack.back === false,
      JSON.stringify(afterBack));
    await pSaved.close();
  });
  await section("saved Help pane", async () => {
    const pAndroid = await browser.newPage();
    pAndroid.on("pageerror", (err) => jsErrors.push(String(err)));
    await pAndroid.evaluateOnNewDocument(() => {
      try {
        localStorage.setItem("aplus.playsheet.tab.v2", "test");
        localStorage.setItem("aplus.mode.v1", "keyboard");
        localStorage.setItem("aplus.pane.v1", "help");
      } catch (e) {}
    });
    await pAndroid.goto(URL + "#debug", { waitUntil: "domcontentloaded", timeout: 15000 });
    const androidBoot = await pAndroid.evaluate(() => {
      const shown = (el) => !!(el && !el.hidden && el.getBoundingClientRect().height > 0 && getComputedStyle(el).display !== "none");
      const st = window.__pfTest.play.state();
      return {
        playMode: document.body.classList.contains("mode-play"),
        sheetOpen: st.sheetOpen,
        tab: st.sheetTab,
        menu: shown(document.getElementById("play-menu")),
        test: shown(document.getElementById("play-panel-test")),
        help: shown(document.getElementById("panel-help")),
        hash: location.hash
      };
    });
    check("a fresh load with a saved Help pane and #debug still opens the main menu list",
      androidBoot.playMode === true && androidBoot.sheetOpen === true && androidBoot.tab === "menu"
        && androidBoot.menu === true && androidBoot.test === false && androidBoot.help === false,
      JSON.stringify(androidBoot));
    await pAndroid.close();
  });
  const pageCopy = await page.evaluate(() => {
    const bottom = document.querySelector(".hint");
    const body = (document.body.innerText || "").replace(/\s+/g, " ");
    return { hasHint: !!bottom, hintText: bottom ? bottom.innerText : "", bodyHasDisclaimer: /No sound is played/.test(body) };
  });
  check("the no-sound disclaimer is gone",
    pageCopy.hasHint === false && pageCopy.bodyHasDisclaimer === false,
    JSON.stringify(pageCopy));

  await openPlaySheet(page, "sound");
  const soundBefore = await page.evaluate(() => {
    const st = document.getElementById("status");
    const kb = document.getElementById("kb-scroll");
    const top = document.querySelector(".top");
    const h1 = document.querySelector("h1");
    const tabs = document.getElementById("mode-switch");
    const btn = document.getElementById("btn-sound");
    const vol = document.getElementById("sound-volume");
    const wrap = document.querySelector(".sound-controls");
    const stR = st.getBoundingClientRect();
    const kbR = kb.getBoundingClientRect();
    const topR = top.getBoundingClientRect();
    const h1R = h1.getBoundingClientRect();
    const tabsR = tabs.getBoundingClientRect();
    const btnR = btn.getBoundingClientRect();
    const mid = (r) => (r.top + r.bottom) / 2;
    return {
      statusTop: Math.round(stR.top),
      statusH: Math.round(stR.height),
      kbTop: Math.round(kbR.top),
      hasToggle: !!(btn && btnR.height > 0 && getComputedStyle(btn).display !== "none"),
      hasSlider: !!(vol && vol.getBoundingClientRect().height > 0 && getComputedStyle(vol).display !== "none"),
      pressed: btn ? btn.getAttribute("aria-pressed") : null,
      label: btn ? btn.getAttribute("aria-label") : null,
      volLabel: vol ? vol.getAttribute("aria-label") : null,
      inHeader: !!(top && top.contains(wrap) && wrap.contains(btn)),
      inStatus: !!(st.contains(wrap) || st.contains(btn)),
      sameRow: Math.abs(mid(btnR) - mid(h1R)) < 8 && Math.abs(mid(btnR) - mid(tabsR)) < 8
        && btnR.bottom <= topR.bottom + 1 && btnR.top >= topR.top - 1,
      afterTitle: btnR.left >= h1R.right - 0.5,
      beforeTabs: tabsR.left >= btnR.right - 0.5,
      hookOff: window.__pfTest.sound.enabled() === false
    };
  });
  check("sound controls sit in the Sound tab, not the status bar",
    soundBefore.hasToggle === true && soundBefore.hasSlider === true
      && soundBefore.pressed === "false" && /Sound off\.?/.test(soundBefore.label || "")
      && /Volume\.?/.test(soundBefore.volLabel || "")
      && soundBefore.inHeader === false && soundBefore.inStatus === false
      && soundBefore.hookOff === true && soundBefore.kbTop > 0,
    JSON.stringify(soundBefore));

  await page.evaluate(() => document.getElementById("btn-sound").click());
  await new Promise((r) => setTimeout(r, 40));
  const soundAfter = await page.evaluate(() => {
    const st = document.getElementById("status");
    const kb = document.getElementById("kb-scroll");
    const btn = document.getElementById("btn-sound");
    return {
      statusTop: Math.round(st.getBoundingClientRect().top),
      statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
      kbTop: Math.round(kb.getBoundingClientRect().top),
      pressed: btn.getAttribute("aria-pressed"),
      label: btn.getAttribute("aria-label"),
      enabled: window.__pfTest.sound.enabled(),
      stored: (function () { try { return JSON.parse(localStorage.getItem("aplus.sound.v1")); } catch (e) { return null; } })()
    };
  });
  check("sound toggle flips aria-pressed and does not move the keyboard",
    soundAfter.pressed === "true" && /Sound on\.?/.test(soundAfter.label || "")
      && soundAfter.enabled === true
      && soundAfter.kbTop === soundBefore.kbTop,
    JSON.stringify({ before: soundBefore, after: soundAfter }));

  const pSound = await browser.newPage();
  pSound.on("pageerror", (err) => jsErrors.push(String(err)));
  // Keep the stored "on" preference to verify it persists; still reset the pane.
  await pSound.evaluateOnNewDocument(() => { try { localStorage.removeItem("aplus.pane.v1"); } catch (e) {} });
  await pSound.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
  await new Promise((r) => setTimeout(r, 300));
  const soundPersisted = await pSound.evaluate(() => {
    const btn = document.getElementById("btn-sound");
    return {
      pressed: btn ? btn.getAttribute("aria-pressed") : null,
      label: btn ? btn.getAttribute("aria-label") : null,
      enabled: window.__pfTest.sound.enabled(),
      stored: (function () { try { return JSON.parse(localStorage.getItem("aplus.sound.v1")); } catch (e) { return null; } })()
    };
  });
  await pSound.close();
  check("sound on/off preference persists",
    soundPersisted.pressed === "true" && soundPersisted.enabled === true
      && soundPersisted.stored && soundPersisted.stored.on === true,
    JSON.stringify(soundPersisted));
  // Speaker mute toggle follows the outlined pill on/off language, with a % readout.
  await openPlaySheet(page, "sound");
  const soundLook = async () => page.evaluate(() => {
    const btn = document.getElementById("btn-sound");
    const vol = document.getElementById("sound-volume");
    const out = document.getElementById("sound-volume-out");
    const root = getComputedStyle(document.documentElement);
    const probe = document.createElement("span");
    document.body.appendChild(probe);
    const resolve = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
    const colors = { accent: resolve(root.getPropertyValue("--accent").trim()), border: resolve(root.getPropertyValue("--border").trim()),
      bgElev: resolve(root.getPropertyValue("--bg-elev").trim()), dim: resolve(root.getPropertyValue("--text-dim").trim()), text: resolve(root.getPropertyValue("--text").trim()) };
    probe.remove();
    const cs = getComputedStyle(btn), vs = getComputedStyle(vol);
    return { pressed: btn.getAttribute("aria-pressed"), border: cs.borderTopColor, shadow: cs.boxShadow, bg: cs.backgroundColor,
      color: cs.color, volAccent: vs.accentColor, volOpacity: vs.opacity, out: out ? out.textContent : null,
      outColor: out ? getComputedStyle(out).color : null, value: vol.value, enabled: window.__pfTest.sound.enabled(), colors };
  });
  await page.evaluate(() => { window.__pfTest.sound.setEnabled(false); window.__pfTest.sound.setVolume(0.7); });
  await new Promise((r) => setTimeout(r, 180)); // let the 140ms border fade finish before reading colors
  const lookOff = await soundLook();
  await page.evaluate(() => window.__pfTest.sound.setEnabled(true));
  await new Promise((r) => setTimeout(r, 180));
  const lookOn = await soundLook();
  await page.evaluate(() => document.documentElement.setAttribute("data-pill-fill", "tinted"));
  await new Promise((r) => setTimeout(r, 180));
  const lookTint = await soundLook();
  await page.evaluate(() => document.documentElement.removeAttribute("data-pill-fill"));
  check("speaker mute toggle reads off when muted and outlined on when on, with a % readout",
    lookOff.pressed === "false" && lookOff.border === lookOff.colors.border && lookOff.bg === lookOff.colors.bgElev
      && lookOff.color === lookOff.colors.dim && lookOff.shadow === "none"
      && lookOff.volAccent === lookOff.colors.dim && Number(lookOff.volOpacity) < 1
      && lookOff.out === "70%" && lookOff.outColor === lookOff.colors.dim
      && lookOn.pressed === "true" && lookOn.border === lookOn.colors.accent && lookOn.shadow.includes(lookOn.colors.accent)
      && lookOn.bg === lookOn.colors.bgElev && lookOn.color === lookOn.colors.text
      && lookOn.volAccent === lookOn.colors.accent && lookOn.volOpacity === "1"
      && lookOn.out === "70%" && lookOn.outColor === lookOn.colors.text
      && lookTint.pressed === "true" && lookTint.bg === lookOn.bg,
    JSON.stringify({ lookOff, lookOn, lookTint }));

  // Moving the slider while muted changes the level, updates the readout, and turns sound back on.
  await page.evaluate(() => { window.__pfTest.sound.setEnabled(false); window.__pfTest.sound.setVolume(0.7); });
  const volBox = await page.evaluate(() => { const r = document.getElementById("sound-volume").getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.mouse.click(volBox.x + volBox.w * 0.4, volBox.y + volBox.h / 2);
  await new Promise((r) => setTimeout(r, 80));
  const lookDrag = await soundLook();
  check("moving the volume slider while muted updates the % readout and unmutes",
    lookDrag.enabled === true && lookDrag.pressed === "true" && lookDrag.out === lookDrag.value + "%" && lookDrag.value !== "70",
    JSON.stringify(lookDrag));

  // Leave the shared page and storage in the default off state for later tests.
  await page.evaluate(() => window.__pfTest.sound.setEnabled(false));

  const pLandSound = await browser.newPage();
  pLandSound.on("pageerror", (err) => jsErrors.push(String(err)));
  await pLandSound.setViewport({
    width: 915, height: 412, deviceScaleFactor: 1,
    isMobile: true, hasTouch: true, isLandscape: true
  });
  await pLandSound.evaluateOnNewDocument(() => {
    try { localStorage.removeItem("aplus.pane.v1"); localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.color.v1"); } catch (e) {}
  });
  await pLandSound.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
  await new Promise((r) => setTimeout(r, 300));
  await openPlaySheet(pLandSound, "sound");
  const landSound = await pLandSound.evaluate(() => {
    const st = document.getElementById("status");
    const kb = document.getElementById("kb-scroll");
    const top = document.querySelector(".top");
    const h1 = document.querySelector("h1");
    const tabs = document.getElementById("mode-switch");
    const btn = document.getElementById("btn-sound");
    const vol = document.getElementById("sound-volume");
    const wrap = document.querySelector(".sound-controls");
    const stR = st.getBoundingClientRect();
    const topR = top.getBoundingClientRect();
    const h1R = h1.getBoundingClientRect();
    const tabsR = tabs.getBoundingClientRect();
    const btnR = btn.getBoundingClientRect();
    const volR = vol.getBoundingClientRect();
    const mid = (r) => (r.top + r.bottom) / 2;
    return {
      statusH: Math.round(stR.height),
      statusTop: Math.round(stR.top),
      kbTop: Math.round(kb.getBoundingClientRect().top),
      sliderVisible: !!(vol && volR.height > 0 && getComputedStyle(vol).display !== "none"),
      toggleVisible: !!(btn && btnR.height > 0 && getComputedStyle(btn).display !== "none"),
      inHeader: !!(top && top.contains(wrap) && wrap.contains(btn)),
      inStatus: !!(st.contains(wrap) || st.contains(btn)),
      sameRow: Math.abs(mid(btnR) - mid(h1R)) < 8 && Math.abs(mid(btnR) - mid(tabsR)) < 8
        && btnR.bottom <= topR.bottom + 1 && volR.bottom <= topR.bottom + 1,
      afterTitle: btnR.left >= h1R.right - 0.5,
      beforeTabs: tabsR.left >= volR.right - 0.5,
      beside: volR.left >= btnR.right - 0.5
    };
  });
  await pLandSound.close();
  check("volume slider is visible in the landscape Sound tab",
    landSound.sliderVisible === true && landSound.toggleVisible === true
      && landSound.inHeader === false && landSound.inStatus === false
      && landSound.beside === true && landSound.kbTop > 0,
    JSON.stringify(landSound));

  async function soundHeaderAndStatusFit(p) {
    return p.evaluate(() => {
      const st = document.getElementById("status");
      const msg = st.querySelector(".msg");
      const top = document.querySelector(".top");
      const wrap = document.querySelector(".sound-controls");
      const btn = document.getElementById("btn-sound");
      const vol = document.getElementById("sound-volume");
      const tabs = document.getElementById("mode-switch");
      const prev = { cls: st.className, html: msg.innerHTML, role: st.getAttribute("role"), tab: st.getAttribute("tabindex") };
      st.className = "status is-connect";
      st.setAttribute("role", "button");
      st.setAttribute("tabindex", "0");
      msg.textContent = "Tap to connect MIDI keyboard";
      const msgOverflow = msg.scrollWidth <= msg.clientWidth;
      const stOverflow = st.scrollWidth <= st.clientWidth;
      const btnR = btn.getBoundingClientRect();
      const volR = vol.getBoundingClientRect();
      const topR = top.getBoundingClientRect();
      const visible = (el, r) => !!(el && r.height > 0 && getComputedStyle(el).display !== "none");
      const out = {
        inHeader: !!(top && top.contains(wrap) && wrap.contains(btn)),
        inStatus: !!(st.contains(wrap) || st.contains(btn)),
        toggleVisible: visible(btn, btnR),
        sliderVisible: visible(vol, volR),
        label: btn ? btn.getAttribute("aria-label") : null,
        volLabel: vol ? vol.getAttribute("aria-label") : null,
        msgOverflow,
        stOverflow,
        msgScroll: msg.scrollWidth,
        msgClient: msg.clientWidth,
        text: msg.textContent,
        inTopRow: btnR.top >= topR.top - 1 && btnR.bottom <= topR.bottom + 1
          && tabs.getBoundingClientRect().left >= (volR.width ? volR.right : btnR.right) - 0.5,
        playMode: document.body.classList.contains("mode-play"),
        statusHidden: (function () {
          const wrap = document.querySelector(".status-wrap");
          const r = wrap.getBoundingClientRect();
          return getComputedStyle(wrap).display === "none" || r.height === 0;
        })(),
        headerVisible: topR.height > 0 && getComputedStyle(top).display !== "none",
        inSheet: !!(document.getElementById("play-sheet") && document.getElementById("play-sheet").contains(wrap)),
        testSwitch: (function () {
          const btn = document.getElementById("play-to-test");
          const r = btn && btn.getBoundingClientRect();
          return !!(btn && r && r.height > 0 && getComputedStyle(btn).display !== "none");
        })()
      };
      st.className = prev.cls;
      msg.innerHTML = prev.html;
      if (prev.role) st.setAttribute("role", prev.role); else st.removeAttribute("role");
      if (prev.tab) st.setAttribute("tabindex", prev.tab); else st.removeAttribute("tabindex");
      return out;
    });
  }
  const phoneSoundPages = [];
  for (const [name, w, h, land] of [
    ["portrait-390", 390, 844, false],
    ["portrait-360", 360, 800, false],
    ["portrait-320", 320, 680, false],
    ["landscape-915x412", 915, 412, true]
  ]) {
    const pFit = await browser.newPage();
    pFit.on("pageerror", (err) => jsErrors.push(String(err)));
    await pFit.setViewport({
      width: w, height: h, deviceScaleFactor: 1,
      isMobile: true, hasTouch: true, isLandscape: !!land
    });
    await pFit.evaluateOnNewDocument(() => {
      try {
        localStorage.removeItem("aplus.pane.v1");
        localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.color.v1");
        localStorage.removeItem("aplus.mode.v1");
        localStorage.removeItem("aplus.playsheet.tab.v1"); localStorage.removeItem("aplus.playsheet.tab.v2");
      } catch (e) {}
    });
    await pFit.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 200));
    await openPlaySheet(pFit, "sound");
    const playMode = await soundHeaderAndStatusFit(pFit);
    const midiFit = await pFit.evaluate(() => {
      const msg = document.getElementById("play-midi-msg");
      const kb = document.getElementById("kb-scroll").getBoundingClientRect();
      const card = document.querySelector(".play-sheet-card");
      const cr = card ? card.getBoundingClientRect() : { bottom: 0 };
      return {
        text: (msg.innerText || "").replace(/\s+/g, " ").trim(),
        msgOverflow: msg.scrollWidth <= msg.clientWidth + 1,
        cardOverKeys: cr.bottom > kb.top + 1,
        pianoBottom: Math.round(kb.bottom),
        vh: window.innerHeight
      };
    });
    await pFit.evaluate(() => { try { localStorage.removeItem("aplus.mode.v1"); } catch (e) {} });
    await pFit.close();
    phoneSoundPages.push({ name, playMode, midiFit });
    check("header and status bar stay hidden and sound controls are in the Sound tab at " + name,
      playMode.playMode === true && playMode.statusHidden === true
        && playMode.headerVisible === false && playMode.inHeader === false
        && playMode.inSheet === true && playMode.inStatus === false
        && playMode.toggleVisible === true && playMode.sliderVisible === true
        && /Sound off\.?/.test(playMode.label || "") && /Volume\.?/.test(playMode.volLabel || "")
        && midiFit.cardOverKeys === false && midiFit.pianoBottom >= midiFit.vh - 16,
      JSON.stringify({ playMode, midiFit }));
  }
  await page.evaluate(() => { try { localStorage.removeItem("aplus.mode.v1"); } catch (e) {} });

  const soundLevels = await page.evaluate(async () => {
    const out = {};
    for (const id of ["small-speaker", "full-range"]) {
      out[id] = await window.__pfTest.sound.analyze(id);
    }
    return out;
  });
  console.log("SOUND LEVELS " + JSON.stringify(soundLevels));
  function profileEven(id) {
    const r = soundLevels[id];
    return r && r.even === true && r.spreadDb <= 3.1
      && r.notes.C3 && r.notes.C4 && r.notes.C5
      && r.notes.C3.clipped !== true && r.notes.C4.clipped !== true && r.notes.C5.clipped !== true
      && r.chord && r.chord.clipped !== true;
  }
  check("small-speaker profile keeps C3–C5 within 3 dB and a 6-note chord does not clip",
    profileEven("small-speaker"),
    JSON.stringify(soundLevels["small-speaker"]));
  check("full-range profile keeps C3–C5 within 3 dB and a 6-note chord does not clip",
    profileEven("full-range"),
    JSON.stringify(soundLevels["full-range"]));

  const statusText = await page.evaluate(() => document.querySelector("#status .msg").innerText);
  console.log("STATUS  " + statusText.replace(/\s+/g, " "));
  check("status mentions connect or MIDI", /midi|connect|allow|device|permission/i.test(statusText), statusText.slice(0, 180));

  const statusHeights = await page.evaluate(() => {
    const body = document.body;
    const st = document.getElementById("status");
    if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test");
    const msg = st.querySelector(".msg");
    const prev = { body: body.className, status: st.className, html: msg.innerHTML, cursor: st.style.cursor };
    body.classList.remove("idle");
    body.classList.add("has-access");
    const samples = [
      ["ok", "Connected: <strong>Digital Piano</strong>"],
      ["warn", "Connect a MIDI keyboard"],
      ["err", "MIDI isn't allowed for this site.<br>Allow MIDI in the browser's site settings."],
      ["warn", "Checking for MIDI<span class=\"dots\"><span>.</span><span>.</span><span>.</span></span>"],
      ["warn", "Scanning<span class=\"dots\"><span>.</span><span>.</span><span>.</span></span>"],
      ["warn", "Waiting for permission<span class=\"dots\"><span>.</span><span>.</span><span>.</span></span><br>Tap <strong>Allow</strong> if asked."],
      ["err", "No answer from the browser.<br><button type=\"button\" class=\"reload-link\">Reload</button> to try again."],
      ["connect", "Tap to connect MIDI keyboard"]
    ];
    const hs = samples.map(function (s) {
      st.className = "status is-" + s[0];
      msg.innerHTML = s[1];
      if (window.__pfTest.syncPlayMidi) window.__pfTest.syncPlayMidi();
      const box = document.getElementById("play-midi");
      return Math.round((box || st).getBoundingClientRect().height);
    });
    body.className = prev.body;
    st.className = prev.status;
    msg.innerHTML = prev.html;
    st.style.cursor = prev.cursor;
    return hs;
  });
  check("MIDI status row stays visible across states",
    statusHeights.length > 1 && statusHeights.every((h) => h > 0),
    JSON.stringify(statusHeights));

  async function loadChecking() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      if (navigator.permissions && navigator.permissions.query) {
        const q = navigator.permissions.query.bind(navigator.permissions);
        navigator.permissions.query = (d) =>
          d && d.name === "midi" ? new Promise(() => {}) : q(d);
      }
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 300));
    const info = await p.evaluate(() => {
      const msg = document.querySelector("#status .msg");
      return {
        text: msg ? msg.textContent.replace(/\s+/g, " ").trim() : "",
        hasDots: !!(msg && msg.querySelector(".dots")),
        dotCount: msg ? msg.querySelectorAll(".dots span").length : 0
      };
    });
    await p.close();
    return info;
  }
  const checking = await loadChecking();
  check("checking status has animated dots",
    checking.hasDots && checking.dotCount === 3 && checking.text === "Checking for MIDI...",
    JSON.stringify(checking));

  function fakeMidiPerm(state) {
    const inputs = new Map();
    inputs.set("in1", {
      id: "in1", name: "Digital Piano", type: "input", state: "connected",
      connection: "open", onmidimessage: null,
      open() { return Promise.resolve(this); }, close() {}
    });
    const access = { inputs, outputs: new Map(), onstatechange: null, sysexEnabled: false };
    navigator.requestMIDIAccess = () => Promise.resolve(access);
    const q = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (d) =>
      d && d.name === "midi"
        ? Promise.resolve({ state: state, onchange: null, addEventListener() {}, removeEventListener() {} })
        : q(d);
    window.__pfBtnSeen = false;
    window.__pfBtnStop = false;
    function visibleConnect() {
      const st = document.getElementById("status");
      if (!st || !st.classList.contains("is-connect")) return false;
      const btn = document.getElementById("play-midi-connect");
      if (!btn || btn.hidden) return false;
      const cs = getComputedStyle(btn);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = btn.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }
    function sample() {
      if (visibleConnect()) window.__pfBtnSeen = true;
    }
    function startWatch() {
      if (!document.documentElement) { requestAnimationFrame(startWatch); return; }
      new MutationObserver(sample).observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style"]
      });
      (function tick() { sample(); if (!window.__pfBtnStop) requestAnimationFrame(tick); })();
    }
    startWatch();
  }

  async function loadWithPerm(perm) {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(fakeMidiPerm, perm);
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 800));
    await p.evaluate(() => { if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test"); });
    const info = await p.evaluate(() => {
      const st = document.getElementById("status");
      const btn = document.getElementById("play-midi-connect");
      const br = btn && btn.getBoundingClientRect();
      const visible = !!(st && st.classList.contains("is-connect") && btn && !btn.hidden
        && br && br.width > 0 && getComputedStyle(btn).display !== "none");
      return {
        seen: !!window.__pfBtnSeen,
        nowVisible: visible,
        role: st ? st.getAttribute("role") : "",
        body: document.body.className,
        status: (document.querySelector("#status .msg") || {}).innerText || ""
      };
    });
    await p.evaluate(() => { window.__pfBtnStop = true; });
    await p.close();
    return info;
  }

  const grantedLoad = await loadWithPerm("granted");
  console.log("LOAD granted", JSON.stringify(grantedLoad));
  check("connect button never appears when permission is already granted",
    grantedLoad.seen === false && grantedLoad.nowVisible === false,
    JSON.stringify(grantedLoad));

  const promptLoad = await loadWithPerm("prompt");
  console.log("LOAD prompt", JSON.stringify(promptLoad));
  check("connect button appears when permission is prompt",
    promptLoad.seen === true && promptLoad.nowVisible === true,
    JSON.stringify(promptLoad));

  // (c) + (a): stalled permission query, then granted after the 3s timeout,
  // with a click in between. requestMIDIAccess is delayed so the click and
  // the auto-connect overlap.
  async function loadGuardRace() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      window.__midiCalls = 0;
      navigator.requestMIDIAccess = () => {
        window.__midiCalls++;
        return new Promise((resolve) => {
          setTimeout(() => resolve({
            inputs: (() => {
              const inputs = new Map();
              inputs.set("in1", {
                id: "in1", name: "Digital Piano", type: "input", state: "connected",
                connection: "open", onmidimessage: null,
                open() { return Promise.resolve(this); }, close() {}
              });
              return inputs;
            })(),
            outputs: new Map(), onstatechange: null, sysexEnabled: false
          }), 800);
        });
      };
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? new Promise((resolve) => {
              setTimeout(() => {
                resolve({ state: "granted", onchange: null, addEventListener() {}, removeEventListener() {} });
              }, 3600);
            })
          : q(d);
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await p.evaluate(() => { if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test"); });
    await new Promise((r) => setTimeout(r, 2000));
    const at2s = await p.evaluate(() => {
      const st = document.getElementById("status");
      const msg = st && st.querySelector(".msg");
      const btn = document.getElementById("play-midi-connect");
      const br = btn && btn.getBoundingClientRect();
      const visible = !!(st && st.classList.contains("is-connect") && btn && !btn.hidden
        && br && br.width > 0 && getComputedStyle(btn).display !== "none");
      return {
        visible,
        body: document.body.className,
        status: msg ? msg.textContent.replace(/\s+/g, " ").trim() : ""
      };
    });
    await new Promise((r) => setTimeout(r, 1100));
    const at31 = await p.evaluate(() => {
      const st = document.getElementById("status");
      const btn = document.getElementById("play-midi-connect");
      const br = btn && btn.getBoundingClientRect();
      const visible = !!(st && st.classList.contains("is-connect") && btn && !btn.hidden
        && br && br.width > 0 && getComputedStyle(btn).display !== "none");
      return { visible, body: document.body.className, status: (st.querySelector(".msg") || {}).innerText || "" };
    });
    if (at31.visible) {
      await p.evaluate(() => document.getElementById("status").click());
    }
    await new Promise((r) => setTimeout(r, 1500));
    const after = await p.evaluate(() => {
      const st = document.getElementById("status");
      const btn = document.getElementById("play-midi-connect");
      const br = btn && btn.getBoundingClientRect();
      const visible = !!(st && st.classList.contains("is-connect") && btn && !btn.hidden
        && br && br.width > 0 && getComputedStyle(btn).display !== "none");
      return {
        calls: window.__midiCalls,
        hasAccess: document.body.classList.contains("has-access"),
        isConnected: document.body.classList.contains("is-connected"),
        btnVisible: visible,
        status: (document.querySelector("#status .msg") || {}).innerText || ""
      };
    });
    await p.close();
    return { at2s, at31, after };
  }
  const race = await loadGuardRace();
  console.log("GUARD race", JSON.stringify(race));
  check("connect button hidden at 2s while permission check is stalled",
    race.at2s.visible === false && /Checking for MIDI/.test(race.at2s.status),
    JSON.stringify(race.at2s));
  check("connect button visible after 3s safety timeout",
    race.at31.visible === true,
    JSON.stringify(race.at31));
  check("click then granted auto-connect calls requestMIDIAccess once and connects",
    race.after.calls === 1 && race.after.hasAccess === true && race.after.isConnected === true && race.after.btnVisible === false,
    JSON.stringify(race.after));

  async function loadDoubleClick() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      window.__midiCalls = 0;
      navigator.requestMIDIAccess = () => {
        window.__midiCalls++;
        return new Promise((resolve) => {
          setTimeout(() => resolve({
            inputs: (() => {
              const inputs = new Map();
              inputs.set("in1", {
                id: "in1", name: "Digital Piano", type: "input", state: "connected",
                connection: "open", onmidimessage: null,
                open() { return Promise.resolve(this); }, close() {}
              });
              return inputs;
            })(),
            outputs: new Map(), onstatechange: null, sysexEnabled: false
          }), 400);
        });
      };
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: "prompt", onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 300));
    await p.waitForFunction(() => {
      const st = document.getElementById("status");
      return st && st.classList.contains("is-connect");
    }, { timeout: 3000 });
    await p.evaluate(() => {
      const st = document.getElementById("status");
      st.click();
      st.click();
    });
    await new Promise((r) => setTimeout(r, 700));
    const info = await p.evaluate(() => ({
      calls: window.__midiCalls,
      hasAccess: document.body.classList.contains("has-access"),
      isConnected: document.body.classList.contains("is-connected")
    }));
    await p.close();
    return info;
  }
  const dbl = await loadDoubleClick();
  console.log("GUARD double-click", JSON.stringify(dbl));
  check("double-click on connect calls requestMIDIAccess once",
    dbl.calls === 1 && dbl.hasAccess === true,
    JSON.stringify(dbl));

  async function loadNoAnswer() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      navigator.requestMIDIAccess = () => new Promise(() => {});
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: "prompt", onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
      const orig = window.setTimeout;
      window.setTimeout = function (fn, ms, ...args) {
        if (ms === 8000) ms = 40;
        return orig.call(this, fn, ms, ...args);
      };
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await p.evaluate(() => { if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test"); });
    await new Promise((r) => setTimeout(r, 300));
    await p.waitForFunction(() => {
      const st = document.getElementById("status");
      return st && st.classList.contains("is-connect");
    }, { timeout: 3000 });
    await p.evaluate(() => document.getElementById("status").click());
    await p.waitForFunction(() => {
      const msg = document.querySelector("#status .msg");
      return msg && /Waiting for permission/.test(msg.textContent);
    }, { timeout: 3000 });
    const waiting = await p.evaluate(() => {
      const st = document.getElementById("status");
      const msg = st.querySelector(".msg");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        hasDots: !!(msg.querySelector(".dots")),
        dotCount: msg.querySelectorAll(".dots span").length,
        isConnect: st.classList.contains("is-connect"),
        role: st.getAttribute("role"),
        statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height)
      };
    });
    await p.waitForFunction(() => {
      const msg = document.querySelector("#status .msg");
      return msg && /No answer from the browser/.test(msg.textContent);
    }, { timeout: 3000 });
    const info = await p.evaluate(() => {
      const st = document.getElementById("status");
      const msg = st.querySelector(".msg");
      const link = msg.querySelector(".reload-link");
      const boxH = () => {
        if (window.__pfTest.syncPlayMidi) window.__pfTest.syncPlayMidi();
        const box = document.getElementById("play-midi");
        return Math.round((box || st).getBoundingClientRect().height);
      };
      const noAnswerH = boxH();
      const prev = { html: msg.innerHTML, cls: st.className };
      st.className = "status is-ok";
      msg.innerHTML = "Connected: <strong>Digital Piano</strong>";
      const connectedH = boxH();
      st.className = "status is-warn";
      msg.innerHTML = "Connect a MIDI keyboard";
      const warnH = boxH();
      st.className = prev.cls;
      msg.innerHTML = prev.html;
      const restoredLink = msg.querySelector(".reload-link");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        hasLink: !!(link && link.textContent.trim() === "Reload"),
        tag: link ? link.tagName.toLowerCase() : "",
        type: link ? link.getAttribute("type") : "",
        noAnswerH,
        connectedH,
        warnH,
        restoredHasLink: !!(restoredLink && restoredLink.textContent.trim() === "Reload"),
        isConnect: st.classList.contains("is-connect"),
        role: st.getAttribute("role")
      };
    });
    await p.close();
    return { waiting, after: info, ...info };
  }
  const noAnswer = await loadNoAnswer();
  console.log("WAITING", JSON.stringify(noAnswer.waiting));
  console.log("NO-ANSWER", JSON.stringify(noAnswer.after));
  const wait = noAnswer.waiting;
  check("waiting status has animated dots",
    wait.hasDots === true && wait.dotCount === 3 && /Waiting for permission\.\.\.\s*Tap Allow if asked/.test(wait.text),
    JSON.stringify(wait));
  check("waiting status is not a connect button while the request is pending",
    wait.isConnect === false && wait.role === "status",
    JSON.stringify(wait));
  check("no-answer status says Reload to try again",
    /No answer from the browser\.\s*Reload to try again/.test(noAnswer.text),
    noAnswer.text);
  check("no-answer status has a Reload link",
    noAnswer.hasLink === true && noAnswer.tag === "button" && noAnswer.type === "button",
    JSON.stringify(noAnswer.after));
  check("no-answer status box height matches other states",
    noAnswer.noAnswerH > 0 && noAnswer.connectedH > 0 && noAnswer.warnH > 0 && wait.statusH > 0,
    JSON.stringify({ noAnswerH: noAnswer.noAnswerH, connectedH: noAnswer.connectedH, warnH: noAnswer.warnH, waitingH: wait.statusH }));
  check("no-answer status is not a connect button",
    noAnswer.isConnect === false && noAnswer.role === "status" && noAnswer.hasLink === true,
    JSON.stringify(noAnswer.after));

  async function loadDenied() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      navigator.requestMIDIAccess = () => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: "prompt", onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 300));
    await p.waitForFunction(() => {
      const st = document.getElementById("status");
      return st && st.classList.contains("is-connect");
    }, { timeout: 3000 });
    await p.evaluate(() => document.getElementById("status").click());
    await p.waitForFunction(() => document.body.classList.contains("blocked"), { timeout: 3000 });
    const info = await p.evaluate(() => {
      const st = document.getElementById("status");
      return {
        isConnect: st.classList.contains("is-connect"),
        role: st.getAttribute("role"),
        blocked: document.body.classList.contains("blocked"),
        status: (document.querySelector("#status .msg") || {}).innerText || ""
      };
    });
    await p.close();
    return info;
  }
  const denied = await loadDenied();
  console.log("DENIED", JSON.stringify(denied));
  check("denied status is a message, not a connect button",
    denied.isConnect === false && denied.role === "status" && denied.blocked === true && /isn't allowed|is blocked/.test(denied.status),
    JSON.stringify(denied));

  async function loadHotplug() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      try { localStorage.removeItem("aplus.pane.v1"); } catch (e) {} // the status shows in the default Stats pane
      function makeInput(id, name, state) {
        const input = {
          id, name, type: "input",
          state: state || "connected",
          connection: "closed",
          _handler: null,
          _sets: 0,
          _messages: 0,
          get onmidimessage() { return this._handler; },
          set onmidimessage(fn) {
            this._sets++;
            this._handler = fn;
          },
          open() {
            this.connection = "open";
            this._opened = (this._opened || 0) + 1;
            return Promise.resolve(this);
          },
          close() { this.connection = "closed"; },
          fire(bytes) {
            if (typeof this._handler === "function") {
              this._messages++;
              this._handler({
                data: bytes,
                timeStamp: performance.now(),
                target: this
              });
            }
          }
        };
        return input;
      }
      function makeAccess() {
        const inputs = new Map();
        const access = {
          inputs,
          outputs: new Map(),
          onstatechange: null,
          sysexEnabled: false,
          _listeners: [],
          addEventListener(type, fn) {
            if (type === "statechange") this._listeners.push(fn);
          },
          removeEventListener(type, fn) {
            this._listeners = this._listeners.filter((f) => f !== fn);
          },
          dispatch(port) {
            const ev = { port, type: "statechange" };
            if (typeof this.onstatechange === "function") this.onstatechange(ev);
            this._listeners.slice().forEach((fn) => fn(ev));
          }
        };
        return access;
      }
      window.__fakeMidi = {
        requestCount: 0,
        access: makeAccess(),
        makeInput,
        makeAccess
      };
      navigator.requestMIDIAccess = () => {
        window.__fakeMidi.requestCount++;
        return Promise.resolve(window.__fakeMidi.access);
      };
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: "granted", onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    // Existing hotplug steps (statechange, Scan again) must not race the
    // silent auto-detect poll. Coverage for that poll is in loadAutoDetect.
    await p.evaluate(() => {
      if (window.__pfTest && window.__pfTest.autoDetect) {
        window.__pfTest.autoDetect({ enabled: false });
      }
    });
    await new Promise((r) => setTimeout(r, 400));

    const empty = await p.evaluate(() => {
      if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test");
      const st = document.getElementById("status");
      const msg = st.querySelector(".msg");
      const link = msg.querySelector(".scan-link");
      const playMsg = document.getElementById("play-midi-msg");
      const playText = playMsg ? playMsg.innerText.replace(/\s+/g, " ").trim() : "";
      const playLineCount = playMsg ? playMsg.getClientRects().length : 0;
      const strayDot = playMsg ? /^\s*\.\s*$/m.test(playMsg.innerText) : false;
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        hasScan: !!(link && link.textContent.trim() === "scan again"),
        hasAccess: document.body.classList.contains("has-access"),
        isConnected: document.body.classList.contains("is-connected"),
        statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
        kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top),
        requests: window.__fakeMidi.requestCount,
        playText,
        playLineCount,
        playStrayDot: strayDot,
        playRole: playMsg ? playMsg.getAttribute("role") : null,
        playHasScan: !!(playMsg && playMsg.querySelector(".scan-link"))
      };
    });

    // Burst of statechange events for one plug; status should update after the debounce, not immediately.
    await p.evaluate(() => {
      const input = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "connected");
      window.__fakeMidi.input = input;
      window.__fakeMidi.access.inputs.set("in1", input);
      window.__fakeMidi.access.dispatch(input);
      window.__fakeMidi.access.dispatch(input);
      window.__fakeMidi.access.dispatch(input);
    });
    const duringDebounce = await p.evaluate(() => {
      const msg = document.querySelector("#status .msg");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected")
      };
    });
    await new Promise((r) => setTimeout(r, 300));
    const plugged = await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      const msg = document.querySelector("#status .msg");
      const st = document.getElementById("status");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected"),
        opened: input._opened || 0,
        connection: input.connection,
        handlerBound: typeof input.onmidimessage === "function",
        sets: input._sets,
        statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
        kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top)
      };
    });

    // Unplug.
    await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      input.state = "disconnected";
      input.connection = "closed";
      window.__fakeMidi.access.dispatch(input);
    });
    await new Promise((r) => setTimeout(r, 300));
    const unplugged = await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      const msg = document.querySelector("#status .msg");
      const st = document.getElementById("status");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        hasScan: !!(msg.querySelector(".scan-link")),
        isConnected: document.body.classList.contains("is-connected"),
        handlerCleared: input.onmidimessage == null,
        sets: input._sets,
        statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
        kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top)
      };
    });

    // Replug the same input; handler should be a single function, one message => one log row.
    await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      input.state = "connected";
      input.connection = "closed";
      window.__fakeMidi.access.dispatch(input);
    });
    await new Promise((r) => setTimeout(r, 300));
    const replugged = await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      const before = window.__pfTest.getState().logLength;
      input.fire(new Uint8Array([0x90, 60, 100]));
      const after = window.__pfTest.getState().logLength;
      return {
        text: document.querySelector("#status .msg").innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected"),
        handlerBound: typeof input.onmidimessage === "function",
        sets: input._sets,
        messages: input._messages,
        logBefore: before,
        logAfter: after,
        held: !!window.__pfTest.getState().held["60"]
      };
    });

    // Unplug again, then add a *new* input without a statechange and tap Scan again.
    await p.evaluate(() => {
      const input = window.__fakeMidi.input;
      input.state = "disconnected";
      window.__fakeMidi.access.inputs.delete("in1");
      window.__fakeMidi.access.dispatch(input);
    });
    await new Promise((r) => setTimeout(r, 300));
    await p.evaluate(() => {
      const next = window.__fakeMidi.makeInput("in2", "Digital Piano", "connected");
      window.__fakeMidi.input2 = next;
      window.__fakeMidi.access.inputs.set("in2", next);
    });
    const beforeScan = await p.evaluate(() => ({
      text: document.querySelector("#status .msg").innerText.replace(/\s+/g, " ").trim(),
      hasScan: !!document.querySelector(".scan-link"),
      requests: window.__fakeMidi.requestCount,
      kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top)
    }));

    await p.close();
    return { empty, duringDebounce, plugged, unplugged, replugged, beforeScan };
  }
  // Android app: native MIDI through window.AplusNative replaces Web MIDI.
  async function loadNativeBridge() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      window.AplusNative = {
        inputs: () => JSON.stringify([{ id: 7, name: "Garagekey Mini" }]),
        diag: () => JSON.stringify({ sdk: 34, featureMidi: true, featureUsbHost: true, midiManager: true, midi: [],
          usb: [{ name: "Garagekey Mini", vendorId: 1, productId: 2, permission: false, interfaces: [[1, 1], [1, 3]] }],
          events: ["10:00:00 started"] })
      };
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 400));
    const statusText = () => document.querySelector("#status .msg").innerText.replace(/\s+/g, " ").trim();
    const plugged = await p.evaluate(statusText);
    const held = await p.evaluate(() => {
      window.aplusMidiMessage(7, [0x90, 60, 100]);
      const on = !!window.__pfTest.getState().held[60];
      window.aplusMidiMessage(7, [0x80, 60, 0]);
      return { on, off: !window.__pfTest.getState().held[60] };
    });
    await p.evaluate(() => window.aplusMidiDevices([]));
    await new Promise((r) => setTimeout(r, 400));
    const unplugged = await p.evaluate(statusText);
    const help = await p.evaluate(() => {
      window.__pfTest.debug.open();
      return { panel: document.getElementById("debug-body").innerText, report: window.__pfTest.debug.report() };
    });
    await p.close();
    return { plugged, held, unplugged, help };
  }
  const native = await loadNativeBridge();
  check("Android native bridge connects, plays notes and sees the unplug",
    native.plugged === "Connected: Garagekey Mini" && native.held.on && native.held.off &&
      /Connect a MIDI keyboard/.test(native.unplugged),
    JSON.stringify(native));
  check("Help tab shows native USB/MIDI diagnostics and the report includes them",
    /Native USB\/MIDI/i.test(native.help.panel) && /Android sees a USB MIDI device, but its MIDI service lists none/i.test(native.help.panel) &&
      /1\/3 \(MIDI\)/i.test(native.help.panel) && /Native USB\/MIDI[\s\S]*API 34/.test(native.help.report),
    native.help.panel.slice(native.help.panel.indexOf("NATIVE"), native.help.panel.indexOf("EVENT LOG")));

  // Android app 2.0: a USB keyboard MidiManager doesn't list gets a Connect prompt; the tap asks the app for a direct USB link.
  async function loadUsbFallback() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      window.__usbConnects = 0;
      window.AplusNative = {
        inputs: () => JSON.stringify([]),
        usbPending: () => "CASIO USB-MIDI",
        usbConnect: () => { window.__usbConnects++; },
        diag: () => JSON.stringify({ sdk: 34, midi: [], usb: [], events: [], usbLink: true, usbActiveSensing: 7,
          usbPackets: ["10:00:00.100 09 90 3C 64", "10:00:00.200 08 80 3C 00"] })
      };
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 500));
    const statusText = () => document.querySelector("#status .msg").innerText.replace(/\s+/g, " ").trim();
    const prompt = await p.evaluate(() => ({
      status: document.querySelector("#status .msg").innerText.trim(),
      role: document.getElementById("status").getAttribute("role"),
      playMsg: document.getElementById("play-midi-msg").innerText.trim(),
      playBtn: !document.getElementById("play-midi-connect").hidden
    }));
    await p.evaluate(() => document.getElementById("status").click());
    await p.evaluate(() => document.getElementById("play-midi-connect").click());
    const clicks = await p.evaluate(() => window.__usbConnects);
    await p.evaluate(() => {
      window.aplusMidiDevices([{ id: -5, name: "CASIO USB-MIDI" }]);
      window.aplusUsbPending("");
    });
    const linked = await p.evaluate(statusText);
    await new Promise((r) => setTimeout(r, 400));
    const notes = await p.evaluate(() => {
      window.aplusMidiMessage(-5, [0x90, 60, 100]);
      const on = !!window.__pfTest.getState().held[60];
      window.aplusMidiMessage(-5, [0x80, 60, 0]);
      return on && !window.__pfTest.getState().held[60];
    });
    const help = await p.evaluate(() => { window.__pfTest.debug.open(); return document.getElementById("debug-body").innerText; });
    await p.close();
    return { prompt, clicks, linked, notes, help };
  }
  const usbFb = await loadUsbFallback();
  check("USB fallback: unlisted USB keyboard shows a Connect prompt and the tap asks the app to link it",
    usbFb.prompt.status === "Tap to connect CASIO USB-MIDI" && usbFb.prompt.role === "button" &&
      /CASIO USB-MIDI found/.test(usbFb.prompt.playMsg) && usbFb.prompt.playBtn && usbFb.clicks === 2,
    JSON.stringify(usbFb.prompt) + " clicks=" + usbFb.clicks);
  check("USB fallback: once linked the keyboard shows as connected and its notes play",
    usbFb.linked === "Connected: CASIO USB-MIDI" && usbFb.notes, usbFb.linked);
  check("USB fallback: Help lists the raw USB packets",
    /USB PACKET/i.test(usbFb.help) && /09 90 3C 64/.test(usbFb.help) && /7 active-sensing/.test(usbFb.help));

  // Android app 1.6: Soft Piano notes and the Rock beat go to the app's native engine; the rest stays on Web Audio.
  async function loadNativeSound() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      try {
        if (!sessionStorage.getItem("nativeSoundInit")) {
          sessionStorage.setItem("nativeSoundInit", "1");
          localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.beats.v1");
        }
      } catch (e) {}
      const calls = window.__nativeCalls = [];
      const rec = (name) => (...a) => { calls.push([name].concat(a)); return name === "beatStart" ? true : undefined; };
      window.AplusNative = {
        inputs: () => JSON.stringify([{ id: 7, name: "Garagekey Mini" }]),
        diag: () => JSON.stringify({ sdk: 34, midi: [], usb: [], events: [],
          sound: { available: true, running: true, rate: 48000, burst: 192, bufferFrames: 384, bufferMs: 8, underruns: 0, pianoNative: true, service: true, error: "" } }),
        nativeSound: () => JSON.stringify({ version: 1, voices: ["soft-piano"], beats: ["rock"], ok: true }),
        soundConfig: rec("soundConfig"), noteOn: rec("noteOn"), noteOff: rec("noteOff"), allNotesOff: rec("allNotesOff"),
        beatStart: rec("beatStart"), beatStop: rec("beatStop"), beatBpm: rec("beatBpm")
      };
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await p.evaluate(() => window.__pfTest.sound.ready());
    return await p.evaluate(async () => {
      const T = window.__pfTest, S = T.sound, B = T.play.beats, calls = window.__nativeCalls;
      const since = (i) => calls.slice(i).map((c) => c[0] + (c.length > 1 ? ":" + c.slice(1).join(",") : ""));
      const tap = (note, type) => {
        const el = document.querySelector('#keyboard [data-note="' + note + '"]');
        el.dispatchEvent(new PointerEvent(type, { button: 0, pointerId: 3, bubbles: true }));
      };
      const out = {};
      S.setVoice("soft-piano");
      S.setEnabled(true);
      const cfg = calls.filter((c) => c[0] === "soundConfig").map((c) => JSON.parse(c[1]));
      out.config = cfg[cfg.length - 1];
      out.state = S.native();
      let i = calls.length;
      tap(60, "pointerdown");
      out.tapTaps = S.native().taps;
      tap(60, "pointerup");
      window.aplusMidiMessage(7, [0x90, 62, 100]);
      out.midiHeld = !!T.getState().held[62];
      window.aplusMidiMessage(7, [0x80, 62, 0]);
      out.pianoCalls = since(i);
      out.webVoices = S.voices();
      const other = S.defaults().ids.find((id) => id !== "soft-piano");
      i = calls.length;
      S.setVoice(other);
      tap(64, "pointerdown"); tap(64, "pointerup");
      out.otherVoiceCalls = since(i);
      out.otherVoicePiano = S.native().piano;
      S.setVoice("soft-piano");
      B.setMode("beats");
      B.select("rock");
      i = calls.length;
      B.start();
      out.beatNative = S.native().beat;
      const tempo = document.getElementById("play-tempo");
      tempo.value = "120"; tempo.dispatchEvent(new Event("input", { bubbles: true }));
      document.dispatchEvent(new Event("visibilitychange"));
      out.beatCalls = since(i);
      const nonNative = B.table().find((b) => b.id !== "rock").id;
      i = calls.length;
      B.select(nonNative);
      out.switchCalls = since(i);
      out.switchState = { native: S.native().beat, playing: B.state().playing };
      B.select("rock");
      out.backNative = S.native().beat;
      window.aplusNativeStopped();
      out.afterStopped = { native: S.native().beat, playing: B.state().playing };
      B.start();
      window.aplusNativePaused();
      out.afterPaused = { native: S.native().beat, playing: B.state().playing,
        label: (document.getElementById("play-toggle") || {}).textContent };
      window.aplusNativeResumed("rock", 120);
      out.afterResumed = { native: S.native().beat, playing: B.state().playing, bpm: B.state().bpm,
        label: (document.getElementById("play-toggle") || {}).textContent };
      T.debug.open();
      out.help = /Native sound[\s\S]*Running · 48000 Hz · burst 192 · buffer 384 frames \(8 ms\)/i.test(document.getElementById("debug-body").innerText);
      return out;
    }).then(async (out) => {
      // Beats mode is saved now: a reload must still boot (sound.json arrives after the saved mode).
      await p.reload({ waitUntil: "domcontentloaded" });
      await p.waitForFunction(() => window.__pfTest && window.__pfTest.sound.loaded(), { timeout: 8000 }).catch(() => {});
      out.reload = await p.evaluate(() => ({ hooks: !!window.__pfTest, mode: window.__pfTest && window.__pfTest.play.beats.state().mode,
        tempo: document.getElementById("play-tempo-out").textContent }));
      await p.evaluate(() => { localStorage.removeItem("aplus.beats.v1"); localStorage.removeItem("aplus.sound.v1"); });
      return out;
    }).finally(() => p.close());
  }
  const ns = await loadNativeSound();
  check("Android 1.6: Soft Piano taps go to the native engine; keyboard notes are not played twice",
    ns.config && ns.config.enabled === true && ns.config.voice === "soft-piano" && ns.state.piano === true &&
      JSON.stringify(ns.tapTaps) === "[60]" && ns.midiHeld === true &&
      JSON.stringify(ns.pianoCalls.filter((c) => c.indexOf("soundConfig") !== 0)) === JSON.stringify(["noteOn:60,80", "noteOff:60"]) &&
      ns.webVoices === 0,
    JSON.stringify(ns));
  check("Android 1.6: other voices stay on Web Audio",
    ns.otherVoicePiano === false && ns.otherVoiceCalls.every((c) => c.indexOf("soundConfig") === 0),
    JSON.stringify(ns.otherVoiceCalls));
  check("Android 1.6: Rock runs natively (start, BPM, survives hidden page); other beats and Stop fall back to the web loop",
    ns.beatNative === true && JSON.stringify(ns.beatCalls) === JSON.stringify(["beatStart:rock,100", "beatBpm:120"]) &&
      JSON.stringify(ns.switchCalls) === JSON.stringify(["beatStop"]) && ns.switchState.native === false && ns.switchState.playing === true &&
      ns.backNative === true && ns.afterStopped.native === false && ns.afterStopped.playing === false && ns.help === true,
    JSON.stringify({ beat: ns.beatCalls, sw: ns.switchCalls, st: ns.switchState, back: ns.backNative, stopped: ns.afterStopped, help: ns.help }));
  check("Android 1.8: notice Pause and Play keep the web Play/Stop button in sync",
    ns.afterPaused.native === false && ns.afterPaused.playing === false && ns.afterPaused.label === "Play" &&
      ns.afterResumed.native === true && ns.afterResumed.playing === true && ns.afterResumed.bpm === 120 && ns.afterResumed.label === "Stop",
    JSON.stringify({ paused: ns.afterPaused, resumed: ns.afterResumed }));
  check("a reload with Beats mode saved still boots and shows the beat's BPM",
    ns.reload.hooks === true && ns.reload.mode === "beats" && /^1\d\d BPM$/.test(ns.reload.tempo), JSON.stringify(ns.reload));

  // Android app 1.9: the app reports every voice and beat from sound.json, so the page defers all of them.
  async function loadNativeAll() {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => {
      try { localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.beats.v1"); } catch (e) {}
      const calls = window.__nativeCalls = [];
      const rec = (name) => (...a) => { calls.push([name].concat(a)); return name === "beatStart" ? true : undefined; };
      window.AplusNative = {
        inputs: () => "[]", diag: () => "{}",
        // What NativeSound.capsJson() returns for the bundled sound.json.
        nativeSound: () => JSON.stringify({ version: 1, ok: true,
          voices: ["soft-piano", "electric-piano", "organ"], beats: ["rock", "waltz", "swing", "bossa", "hiphop", "click"] }),
        soundConfig: rec("soundConfig"), noteOn: rec("noteOn"), noteOff: rec("noteOff"), allNotesOff: rec("allNotesOff"),
        beatStart: rec("beatStart"), beatStop: rec("beatStop"), beatBpm: rec("beatBpm")
      };
    });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await p.evaluate(() => window.__pfTest.sound.ready());
    return await p.evaluate(() => {
      const T = window.__pfTest, S = T.sound, B = T.play.beats, calls = window.__nativeCalls;
      const since = (i) => calls.slice(i).map((c) => c[0] + (c.length > 1 ? ":" + c.slice(1).join(",") : "")).filter((c) => c.indexOf("soundConfig") !== 0);
      const tap = (note, type) => document.querySelector('#keyboard [data-note="' + note + '"]')
        .dispatchEvent(new PointerEvent(type, { button: 0, pointerId: 5, bubbles: true }));
      const out = { voices: {}, beats: {} };
      S.setEnabled(true);
      for (const id of S.defaults().ids) {
        S.setVoice(id);
        const i = calls.length;
        tap(62, "pointerdown"); tap(62, "pointerup");
        window.aplusMidiMessage; // MIDI notes are played by the app itself before they reach the page
        out.voices[id] = { piano: S.native().piano, calls: since(i), web: S.voices(), voice: S.voice() };
      }
      // A voice change sends the new voice to the app while a tap is held (the app re-strikes it).
      S.setVoice("soft-piano");
      tap(65, "pointerdown");
      const cfgBefore = calls.filter((c) => c[0] === "soundConfig").length;
      S.setVoice("organ");
      out.heldVoiceChange = { cfg: calls.filter((c) => c[0] === "soundConfig").slice(cfgBefore).map((c) => JSON.parse(c[1]).voice), taps: S.native().taps };
      tap(65, "pointerup");
      out.heldRelease = since(calls.length - 1);
      B.setMode("beats");
      const ids = B.table().map((b) => b.id);
      out.beatIds = ids;
      for (const id of ids) {
        const i = calls.length;
        B.select(id); // while a beat plays, selecting restarts the loop on the new one
        if (!B.state().playing) B.start();
        out.beats[id] = { native: S.native().beat, calls: since(i), bpm: B.state().bpm };
      }
      const i = calls.length;
      B.stop();
      out.stop = { calls: since(i), native: S.native().beat, playing: B.state().playing };
      try { localStorage.removeItem("aplus.beats.v1"); localStorage.removeItem("aplus.sound.v1"); } catch (e) {} // later tests share this origin
      return out;
    }).finally(() => p.close());
  }
  const na = await loadNativeAll();
  check("Android 1.9: every voice plays natively (taps reach the app, nothing on Web Audio)",
    Object.keys(na.voices).length === 3 && Object.entries(na.voices).every(([id, v]) =>
      v.piano === true && v.voice === id && v.web === 0 && JSON.stringify(v.calls) === JSON.stringify(["noteOn:62,80", "noteOff:62"])),
    JSON.stringify(na.voices));
  check("Android 1.9: a voice change while a key is held reaches the app, and the held key's release still does",
    JSON.stringify(na.heldVoiceChange.cfg) === JSON.stringify(["organ"]) && JSON.stringify(na.heldVoiceChange.taps) === "[65]" &&
      JSON.stringify(na.heldRelease) === JSON.stringify(["noteOff:65"]),
    JSON.stringify({ c: na.heldVoiceChange, r: na.heldRelease }));
  check("Android 1.9: every beat starts natively with its own BPM; switching restarts it there; Stop stops it",
    na.beatIds.length === 6 && na.beatIds.every((id, k) => {
      const b = na.beats[id], want = k === 0 ? ["beatStart:" + id + "," + b.bpm] : ["beatStop", "beatStart:" + id + "," + b.bpm];
      return b.native === true && JSON.stringify(b.calls) === JSON.stringify(want);
    }) && JSON.stringify(na.stop.calls) === JSON.stringify(["beatStop"]) && na.stop.native === false && na.stop.playing === false,
    JSON.stringify({ beats: na.beats, stop: na.stop }));

  const hotplug = await loadHotplug();
  console.log("HOTPLUG", JSON.stringify(hotplug));
  check("no-keyboard status is a one-line Connect a MIDI keyboard prompt",
    hotplug.empty.hasAccess === true && hotplug.empty.isConnected === false
      && hotplug.empty.hasScan === false
      && hotplug.empty.text === "Connect a MIDI keyboard"
      && hotplug.empty.playText === "Connect a MIDI keyboard"
      && hotplug.empty.playLineCount === 1
      && hotplug.empty.playStrayDot === false
      && hotplug.empty.playHasScan === false
      && hotplug.empty.playRole === "status",
    JSON.stringify(hotplug.empty));
  check("hotplug statechange burst is debounced before connecting",
    hotplug.duringDebounce.isConnected === false && /Connect a MIDI keyboard/.test(hotplug.duringDebounce.text)
      && hotplug.plugged.isConnected === true && /Connected: GarageKey Mini/.test(hotplug.plugged.text)
      && hotplug.plugged.opened >= 1 && hotplug.plugged.handlerBound === true,
    JSON.stringify({ duringDebounce: hotplug.duringDebounce, plugged: hotplug.plugged }));
  check("unplug returns to no-keyboard and clears the handler",
    hotplug.unplugged.isConnected === false && hotplug.unplugged.hasScan === false
      && hotplug.unplugged.handlerCleared === true
      && hotplug.unplugged.text === "Connect a MIDI keyboard",
    JSON.stringify(hotplug.unplugged));
  check("replug binds a single midimessage handler",
    hotplug.replugged.isConnected === true && hotplug.replugged.handlerBound === true
      && hotplug.replugged.messages === 1
      && hotplug.replugged.logAfter === hotplug.replugged.logBefore + 1
      && hotplug.replugged.held === true,
    JSON.stringify(hotplug.replugged));
  check("no-keyboard status has no scan-again link after unplug",
    hotplug.beforeScan.hasScan === false && hotplug.beforeScan.text === "Connect a MIDI keyboard",
    JSON.stringify(hotplug.beforeScan));
  const hotplugTops = [hotplug.empty.kbTop, hotplug.plugged.kbTop, hotplug.unplugged.kbTop, hotplug.beforeScan.kbTop];
  const hotplugHeights = [hotplug.empty.statusH, hotplug.plugged.statusH, hotplug.unplugged.statusH];
  check("hotplug keeps the piano in place",
    hotplugTops.every((v) => v === hotplugTops[0] && v > 0),
    JSON.stringify({ tops: hotplugTops, heights: hotplugHeights }));

  async function loadAutoDetect() {
    function fakeMidiBootstrap(mode) {
      function makeInput(id, name, state) {
        const input = {
          id, name, type: "input",
          state: state || "connected",
          connection: "closed",
          _handler: null,
          _sets: 0,
          _messages: 0,
          get onmidimessage() { return this._handler; },
          set onmidimessage(fn) {
            this._sets++;
            this._handler = fn;
          },
          open() {
            this.connection = "open";
            this._opened = (this._opened || 0) + 1;
            return Promise.resolve(this);
          },
          close() { this.connection = "closed"; },
          fire(bytes) {
            if (typeof this._handler === "function") {
              this._messages++;
              this._handler({
                data: bytes,
                timeStamp: performance.now(),
                target: this
              });
            }
          }
        };
        return input;
      }
      function makeAccess() {
        const inputs = new Map();
        const access = {
          inputs,
          outputs: new Map(),
          onstatechange: null,
          sysexEnabled: false,
          _listeners: [],
          addEventListener(type, fn) {
            if (type === "statechange") this._listeners.push(fn);
          },
          removeEventListener(type, fn) {
            this._listeners = this._listeners.filter((f) => f !== fn);
          },
          dispatch(port) {
            const ev = { port, type: "statechange" };
            if (typeof this.onstatechange === "function") this.onstatechange(ev);
            this._listeners.slice().forEach((fn) => fn(ev));
          }
        };
        return access;
      }
      window.__fakeMidi = {
        requestCount: 0,
        accesses: [],
        handlers: [],
        makeInput,
        makeAccess,
        access: null,
        mode
      };
      if (mode === "fresh-on-refresh") {
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          const a = makeAccess();
          if (window.__fakeMidi.requestCount >= 2 && window.__fakeMidi.pendingInput) {
            a.inputs.set(window.__fakeMidi.pendingInput.id, window.__fakeMidi.pendingInput);
          }
          window.__fakeMidi.access = a;
          window.__fakeMidi.accesses.push(a);
          return Promise.resolve(a);
        };
      } else if (mode === "count-all") {
        window.__fakeMidi.access = makeAccess();
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          return Promise.resolve(window.__fakeMidi.access);
        };
      } else if (mode === "prompt") {
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          const a = makeAccess();
          window.__fakeMidi.access = a;
          return Promise.resolve(a);
        };
      } else {
        window.__fakeMidi.access = makeAccess();
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          return Promise.resolve(window.__fakeMidi.access);
        };
      }
      const perm = mode === "prompt" ? "prompt" : "granted";
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: perm, onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    }

    async function openPage(mode) {
      const p = await browser.newPage();
      p.on("pageerror", (err) => jsErrors.push(String(err)));
      await p.evaluateOnNewDocument(fakeMidiBootstrap, mode || "same-access");
      await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await new Promise((r) => setTimeout(r, 400));
      return p;
    }

    function snap(page) {
      return page.evaluate(() => {
        const st = document.getElementById("status");
        const msg = st.querySelector(".msg");
        const input = window.__fakeMidi && (window.__fakeMidi.input || window.__fakeMidi.pendingInput);
        return {
          text: msg.innerText.replace(/\s+/g, " ").trim(),
          hasScan: !!msg.querySelector(".scan-link"),
          scanning: /Scanning/.test(msg.innerText),
          hasDots: !!msg.querySelector(".dots"),
          isConnected: document.body.classList.contains("is-connected"),
          hasAccess: document.body.classList.contains("has-access"),
          isConnect: st.classList.contains("is-connect"),
          role: st.getAttribute("role"),
          requests: window.__fakeMidi.requestCount,
          opened: input && (input._opened || 0),
          sets: input && input._sets,
          messages: input && input._messages,
          handlerBound: !!(input && typeof input.onmidimessage === "function"),
          statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
          kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top),
          auto: window.__pfTest.autoDetect(),
          logLength: window.__pfTest.getState().logLength
        };
      });
    }

    // 1) Device appears on the current MIDIAccess with no statechange.
    const pSilent = await openPage("same-access");
    const silentEmpty = await snap(pSilent);
    await pSilent.evaluate(() => {
      window.__statusTexts = [];
      const msg = document.querySelector("#status .msg");
      const rec = () => window.__statusTexts.push(msg.innerText.replace(/\s+/g, " ").trim());
      rec();
      new MutationObserver(rec).observe(msg, { childList: true, subtree: true, characterData: true });
      const input = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "connected");
      window.__fakeMidi.input = input;
      window.__fakeMidi.access.inputs.set("in1", input);
    });
    await new Promise((r) => setTimeout(r, 2500));
    const silentFound = await snap(pSilent);
    const silentTexts = await pSilent.evaluate(() => window.__statusTexts);
    await pSilent.close();

    // 2) Device only appears on a fresh MIDIAccess (refresh every ~6s).
    const pFresh = await openPage("fresh-on-refresh");
    await pFresh.evaluate(() => {
      window.__statusTexts = [];
      const msg = document.querySelector("#status .msg");
      const rec = () => window.__statusTexts.push(msg.innerText.replace(/\s+/g, " ").trim());
      rec();
      new MutationObserver(rec).observe(msg, { childList: true, subtree: true, characterData: true });
      window.__fakeMidi.pendingInput = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "connected");
    });
    const freshEmpty = await snap(pFresh);
    await new Promise((r) => setTimeout(r, 6500));
    const freshFound = await snap(pFresh);
    const freshTexts = await pFresh.evaluate(() => window.__statusTexts);
    await pFresh.close();

    // 3–4) Pause while hidden, refresh on visible, stop once connected.
    // Shorter intervals so the pause/stop checks don't take many seconds.
    const pPause = await openPage("same-access");
    await pPause.evaluate(() => {
      window.__pfTest.autoDetect({ enumerateMs: 150, refreshEvery: 3 });
    });
    await new Promise((r) => setTimeout(r, 550));
    const pauseBeforeHide = await snap(pPause);
    await pPause.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const hiddenSnap = await snap(pPause);
    await new Promise((r) => setTimeout(r, 700));
    const stillHidden = await snap(pPause);
    await pPause.evaluate(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await new Promise((r) => setTimeout(r, 200));
    const afterShow = await snap(pPause);
    await pPause.evaluate(() => {
      const input = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "connected");
      window.__fakeMidi.input = input;
      window.__fakeMidi.access.inputs.set("in1", input);
    });
    await new Promise((r) => setTimeout(r, 250));
    const pauseConnected = await snap(pPause);
    const reqAfterConnect = pauseConnected.requests;
    await new Promise((r) => setTimeout(r, 700));
    const stillConnected = await snap(pPause);
    await pPause.close();

    // 5) Many poll/refresh cycles must not stack onmidimessage handlers.
    const pDup = await openPage("same-access");
    await pDup.evaluate(() => {
      window.__fakeMidi.input = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "connected");
      window.__pfTest.autoDetect({ enumerateMs: 50, refreshEvery: 2 });
    });
    await new Promise((r) => setTimeout(r, 550));
    const dupBefore = await snap(pDup);
    await pDup.evaluate(() => {
      window.__fakeMidi.access.inputs.set("in1", window.__fakeMidi.input);
    });
    await new Promise((r) => setTimeout(r, 150));
    const dupAfter = await pDup.evaluate(() => {
      const input = window.__fakeMidi.input;
      const before = window.__pfTest.getState().logLength;
      input.fire(new Uint8Array([0x90, 60, 100]));
      const after = window.__pfTest.getState().logLength;
      return {
        text: document.querySelector("#status .msg").innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected"),
        sets: input._sets,
        messages: input._messages,
        logBefore: before,
        logAfter: after,
        held: !!window.__pfTest.getState().held["60"],
        handlerBound: typeof input.onmidimessage === "function",
        opened: input._opened || 0,
        requests: window.__fakeMidi.requestCount,
        cycles: window.__pfTest.autoDetect().cycles,
        kbTop: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top)
      };
    });
    await pDup.close();

    // 6) Auto-rescan must never call requestMIDIAccess in the prompt state.
    const pPrompt = await openPage("prompt");
    const promptStart = await snap(pPrompt);
    await pPrompt.evaluate(() => {
      if (window.__pfTest && window.__pfTest.autoDetect) {
        window.__pfTest.autoDetect({ enabled: true, enumerateMs: 50, refreshEvery: 2 });
      }
    });
    await new Promise((r) => setTimeout(r, 800));
    const promptLater = await snap(pPrompt);
    await pPrompt.close();

    return {
      silentEmpty, silentFound, silentTexts,
      freshEmpty, freshFound, freshTexts,
      pauseBeforeHide, hiddenSnap, stillHidden, afterShow, pauseConnected, stillConnected, reqAfterConnect,
      dupBefore, dupAfter,
      promptStart, promptLater
    };
  }
  const auto = await loadAutoDetect();
  console.log("AUTODETECT", JSON.stringify({
    silentEmpty: auto.silentEmpty,
    silentFound: auto.silentFound,
    silentTexts: auto.silentTexts,
    freshEmpty: auto.freshEmpty,
    freshFound: auto.freshFound,
    freshTexts: auto.freshTexts,
    pauseBeforeHide: auto.pauseBeforeHide,
    hiddenSnap: auto.hiddenSnap,
    stillHidden: auto.stillHidden,
    afterShow: auto.afterShow,
    pauseConnected: auto.pauseConnected,
    stillConnected: auto.stillConnected,
    dupBefore: auto.dupBefore,
    dupAfter: auto.dupAfter,
    promptStart: auto.promptStart,
    promptLater: auto.promptLater
  }));
  const silentFlicker = (auto.silentTexts || []).some((t) => /Scanning/.test(t));
  const freshFlicker = (auto.freshTexts || []).some((t) => /Scanning/.test(t));
  check("auto-detect finds a device that appears without a statechange, with no Scanning flicker",
    auto.silentEmpty.hasAccess === true && auto.silentEmpty.isConnected === false
      && auto.silentEmpty.hasScan === false && /Connect a MIDI keyboard/.test(auto.silentEmpty.text)
      && auto.silentFound.isConnected === true && /Connected: GarageKey Mini/.test(auto.silentFound.text)
      && auto.silentFound.scanning !== true && silentFlicker === false
      && (auto.silentFound.opened || 0) >= 1 && auto.silentFound.handlerBound === true,
    JSON.stringify({ empty: auto.silentEmpty, found: auto.silentFound, texts: auto.silentTexts }));
  check("auto-detect finds a device that only appears on a fresh MIDIAccess, with no Scanning flicker",
    auto.freshEmpty.isConnected === false && /Connect a MIDI keyboard/.test(auto.freshEmpty.text)
      && auto.freshFound.isConnected === true && /Connected: GarageKey Mini/.test(auto.freshFound.text)
      && auto.freshFound.requests >= 2 && freshFlicker === false
      && (auto.freshFound.opened || 0) >= 1,
    JSON.stringify({ empty: auto.freshEmpty, found: auto.freshFound, texts: auto.freshTexts }));
  check("auto-detect polling pauses while the document is hidden and refreshes when visible",
    auto.stillHidden.requests === auto.hiddenSnap.requests
      && auto.afterShow.requests > auto.stillHidden.requests
      && auto.hiddenSnap.auto.scheduled === false
      && auto.stillHidden.isConnected === false,
    JSON.stringify({
      beforeHide: auto.pauseBeforeHide,
      hidden: auto.hiddenSnap,
      stillHidden: auto.stillHidden,
      afterShow: auto.afterShow
    }));
  check("auto-detect polling stops once a keyboard is connected",
    auto.pauseConnected.isConnected === true && /Connected: GarageKey Mini/.test(auto.pauseConnected.text)
      && auto.stillConnected.isConnected === true
      && auto.stillConnected.requests === auto.reqAfterConnect
      && auto.stillConnected.auto.scheduled === false,
    JSON.stringify({ connected: auto.pauseConnected, later: auto.stillConnected }));
  check("auto-detect does not stack midimessage handlers after many poll cycles",
    auto.dupAfter.isConnected === true && auto.dupAfter.handlerBound === true
      && auto.dupAfter.sets === 1 && auto.dupAfter.messages === 1
      && auto.dupAfter.logAfter === auto.dupAfter.logBefore + 1
      && auto.dupAfter.held === true
      && (auto.dupBefore.auto.cycles || 0) >= 4,
    JSON.stringify({ before: auto.dupBefore, after: auto.dupAfter }));
  check("auto-detect never calls requestMIDIAccess while permission is prompt",
    auto.promptStart.requests === 0 && auto.promptLater.requests === 0
      && auto.promptLater.isConnect === true && auto.promptLater.role === "button"
      && auto.promptLater.hasAccess === false,
    JSON.stringify({ start: auto.promptStart, later: auto.promptLater }));
  const autoTops = [
    auto.silentEmpty.kbTop, auto.silentFound.kbTop,
    auto.freshEmpty.kbTop, auto.freshFound.kbTop,
    auto.pauseConnected.kbTop, auto.stillConnected.kbTop
  ];
  const autoHeights = [
    auto.silentEmpty.statusH, auto.silentFound.statusH,
    auto.freshEmpty.statusH, auto.freshFound.statusH,
    auto.pauseConnected.statusH, auto.stillConnected.statusH
  ];
  check("auto-detect keeps the piano in place",
    autoTops.every((v) => v === autoTops[0] && v > 0),
    JSON.stringify({ tops: autoTops, heights: autoHeights }));

  async function loadResume() {
    function fakeMidiBootstrap(mode) {
      function makeInput(id, name, state) {
        const input = {
          id, name, type: "input",
          state: state || "connected",
          connection: "closed",
          _handler: null,
          _sets: 0,
          _messages: 0,
          get onmidimessage() { return this._handler; },
          set onmidimessage(fn) {
            this._sets++;
            this._handler = fn;
          },
          open() {
            this.connection = "open";
            this._opened = (this._opened || 0) + 1;
            return Promise.resolve(this);
          },
          close() { this.connection = "closed"; this._closed = (this._closed || 0) + 1; },
          fire(bytes) {
            if (typeof this._handler === "function") {
              this._messages++;
              this._handler({
                data: bytes,
                timeStamp: performance.now(),
                target: this
              });
            }
          }
        };
        return input;
      }
      function makeAccess() {
        const inputs = new Map();
        const access = {
          inputs,
          outputs: new Map(),
          onstatechange: null,
          sysexEnabled: false,
          _listeners: [],
          addEventListener(type, fn) {
            if (type === "statechange") this._listeners.push(fn);
          },
          removeEventListener(type, fn) {
            this._listeners = this._listeners.filter((f) => f !== fn);
          },
          dispatch(port) {
            const ev = { port, type: "statechange" };
            if (typeof this.onstatechange === "function") this.onstatechange(ev);
            this._listeners.slice().forEach((fn) => fn(ev));
          }
        };
        return access;
      }
      window.__fakeMidi = { requestCount: 0, makeInput, makeAccess, mode, accesses: [] };
      const perm = mode === "prompt" ? "prompt" : mode === "denied" ? "denied" : "granted";
      if (mode === "stale-on-resume") {
        const first = makeAccess();
        const input1 = makeInput("in1", "GarageKey Mini", "connected");
        first.inputs.set("in1", input1);
        window.__fakeMidi.access = first;
        window.__fakeMidi.input1 = input1;
        window.__fakeMidi.accesses.push(first);
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          if (window.__fakeMidi.requestCount === 1) {
            return Promise.resolve(window.__fakeMidi.access);
          }
          const next = makeAccess();
          const input2 = makeInput("in1", "GarageKey Mini", "connected");
          next.inputs.set("in1", input2);
          window.__fakeMidi.newAccess = next;
          window.__fakeMidi.input2 = input2;
          window.__fakeMidi.access = next;
          window.__fakeMidi.accesses.push(next);
          return Promise.resolve(next);
        };
      } else {
        window.__fakeMidi.access = makeAccess();
        navigator.requestMIDIAccess = () => {
          window.__fakeMidi.requestCount++;
          return Promise.resolve(window.__fakeMidi.access);
        };
      }
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: perm, onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    }

    async function openPage(mode) {
      const p = await browser.newPage();
      p.on("pageerror", (err) => jsErrors.push(String(err)));
      await p.evaluateOnNewDocument(fakeMidiBootstrap, mode);
      await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await new Promise((r) => setTimeout(r, 400));
      return p;
    }

    function hidePage(page, opts) {
      const freeze = !!(opts && opts.freeze);
      return page.evaluate((freeze) => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        if (freeze) document.dispatchEvent(new Event("freeze"));
      }, freeze);
    }
    function showBurst(page, opts) {
      const resume = !!(opts && opts.resume);
      const persisted = !!(opts && opts.persisted);
      return page.evaluate((resume, persisted) => {
        Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("pageshow"));
        if (persisted) {
          try { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); }
          catch (e) { window.dispatchEvent(new Event("pageshow")); }
        }
        if (resume) document.dispatchEvent(new Event("resume"));
      }, resume, persisted);
    }

    // 1) Connected, hide long enough, old access goes stale, new access works.
    const pStale = await openPage("stale-on-resume");
    const before = await pStale.evaluate(() => {
      const input = window.__fakeMidi.input1;
      const beforeLog = window.__pfTest.getState().logLength;
      input.fire(new Uint8Array([0x90, 60, 100]));
      window.__statusTexts = [];
      const msg = document.querySelector("#status .msg");
      const rec = () => window.__statusTexts.push(msg.innerText.replace(/\s+/g, " ").trim());
      rec();
      new MutationObserver(rec).observe(msg, { childList: true, subtree: true, characterData: true });
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected"),
        requests: window.__fakeMidi.requestCount,
        opened: input._opened || 0,
        sets: input._sets,
        messages: input._messages,
        logAfter: window.__pfTest.getState().logLength,
        logBefore: beforeLog,
        held: !!window.__pfTest.getState().held["60"],
        listeners: window.__fakeMidi.accesses[0]._listeners.length
      };
    });
    await hidePage(pStale, { freeze: true });
    const hiddenHeld = await pStale.evaluate(() => {
      const el = document.querySelector("[data-note='60']");
      const st = window.__pfTest.getState();
      return {
        heldClass: el ? el.classList.contains("held") : null,
        heldCount: st.heldCount,
        sustainOn: st.sustainOn,
        sustained: st.sustained.slice(),
        requests: window.__fakeMidi.requestCount,
        oldHandler: typeof window.__fakeMidi.input1.onmidimessage === "function"
      };
    });
    await new Promise((r) => setTimeout(r, 1100));
    await showBurst(pStale, { resume: true });
    await new Promise((r) => setTimeout(r, 200));
    const after = await pStale.evaluate(() => {
      const oldInput = window.__fakeMidi.input1;
      const newInput = window.__fakeMidi.input2;
      const logBeforeFire = window.__pfTest.getState().logLength;
      const oldLogBefore = logBeforeFire;
      oldInput.fire(new Uint8Array([0x90, 64, 100]));
      const afterOldFire = window.__pfTest.getState().logLength;
      const beforeNew = window.__pfTest.getState().logLength;
      if (newInput) newInput.fire(new Uint8Array([0x90, 67, 100]));
      const afterNew = window.__pfTest.getState().logLength;
      const msg = document.querySelector("#status .msg");
      return {
        text: msg.innerText.replace(/\s+/g, " ").trim(),
        isConnected: document.body.classList.contains("is-connected"),
        scanning: /Scanning/.test(msg.innerText),
        texts: window.__statusTexts.slice(),
        requests: window.__fakeMidi.requestCount,
        accessCount: window.__fakeMidi.accesses.length,
        oldHandler: typeof oldInput.onmidimessage === "function",
        oldClosed: oldInput._closed || 0,
        oldConnection: oldInput.connection,
        oldListeners: window.__fakeMidi.accesses[0]._listeners.length,
        oldMessagesAfter: oldInput._messages,
        newBound: !!(newInput && typeof newInput.onmidimessage === "function"),
        newSets: newInput && newInput._sets,
        newOpened: newInput && (newInput._opened || 0),
        newMessages: newInput && newInput._messages,
        logBeforeNew: beforeNew,
        logAfterOldFire: afterOldFire,
        logAfterNew: afterNew,
        held67: !!window.__pfTest.getState().held["67"],
        held64: !!window.__pfTest.getState().held["64"]
      };
    });
    await pStale.close();

    // 2) Short hide while connected must not refresh (clearly safe).
    const pShort = await openPage("stale-on-resume");
    const shortBefore = await pShort.evaluate(() => window.__fakeMidi.requestCount);
    await hidePage(pShort);
    await new Promise((r) => setTimeout(r, 200));
    await showBurst(pShort);
    await new Promise((r) => setTimeout(r, 200));
    const shortAfter = await pShort.evaluate(() => ({
      requests: window.__fakeMidi.requestCount,
      isConnected: document.body.classList.contains("is-connected"),
      sameInput: !!window.__fakeMidi.input1 && !window.__fakeMidi.input2,
      handler: typeof window.__fakeMidi.input1.onmidimessage === "function"
    }));
    await pShort.close();

    // 3) prompt and denied must not request MIDI on a hide/show burst.
    const pPrompt = await openPage("prompt");
    const promptStart = await pPrompt.evaluate(() => window.__fakeMidi.requestCount);
    await hidePage(pPrompt, { freeze: true });
    await new Promise((r) => setTimeout(r, 1100));
    await showBurst(pPrompt, { resume: true });
    await new Promise((r) => setTimeout(r, 200));
    const promptAfter = await pPrompt.evaluate(() => ({
      requests: window.__fakeMidi.requestCount,
      isConnect: document.getElementById("status").classList.contains("is-connect"),
      hasAccess: document.body.classList.contains("has-access")
    }));
    await pPrompt.close();

    const pDenied = await openPage("denied");
    const deniedStart = await pDenied.evaluate(() => window.__fakeMidi.requestCount);
    await hidePage(pDenied, { freeze: true });
    await new Promise((r) => setTimeout(r, 1100));
    await showBurst(pDenied, { resume: true });
    await new Promise((r) => setTimeout(r, 200));
    const deniedAfter = await pDenied.evaluate(() => ({
      requests: window.__fakeMidi.requestCount,
      blocked: document.body.classList.contains("blocked")
    }));
    await pDenied.close();

    return {
      before, hiddenHeld, after,
      shortBefore, shortAfter,
      promptStart, promptAfter,
      deniedStart, deniedAfter
    };
  }
  const resume = await loadResume();
  console.log("RESUME", JSON.stringify(resume));
  const resumeFlicker = (resume.after.texts || []).some((t) => /Scanning/.test(t));
  check("returning to the tab replaces a stale MIDIAccess and receives notes on the new input",
    resume.before.isConnected === true && /Connected: GarageKey Mini/.test(resume.before.text)
      && resume.before.messages === 1 && resume.before.held === true
      && resume.after.isConnected === true && /Connected: GarageKey Mini/.test(resume.after.text)
      && resume.after.scanning !== true && resumeFlicker === false
      && resume.after.newBound === true && (resume.after.newOpened || 0) >= 1
      && resume.after.newMessages === 1
      && resume.after.logAfterNew === resume.after.logBeforeNew + 1
      && resume.after.held67 === true && resume.after.held64 !== true,
    JSON.stringify({ before: resume.before, after: resume.after }));
  check("returning to the tab requests MIDIAccess once per visibility burst",
    resume.after.requests === resume.before.requests + 1
      && resume.after.accessCount === 2,
    JSON.stringify({ before: resume.before.requests, after: resume.after.requests, accesses: resume.after.accessCount }));
  check("returning to the tab detaches the old MIDIAccess handlers",
    resume.after.oldHandler === false
      && resume.after.oldListeners === 0
      && (resume.after.oldClosed || 0) >= 1
      && resume.after.oldConnection === "closed"
      && resume.after.logAfterOldFire === resume.after.logBeforeNew
      && resume.after.newSets === 1,
    JSON.stringify(resume.after));
  check("held keys and sustain are cleared when the tab is hidden",
    resume.before.held === true
      && resume.hiddenHeld.heldClass === false
      && resume.hiddenHeld.heldCount === 0
      && resume.hiddenHeld.sustainOn === false
      && resume.hiddenHeld.sustained.length === 0,
    JSON.stringify({ before: resume.before, hidden: resume.hiddenHeld }));
  check("a trivially short hide while connected does not refresh MIDIAccess",
    resume.shortAfter.requests === resume.shortBefore
      && resume.shortAfter.isConnected === true
      && resume.shortAfter.sameInput === true
      && resume.shortAfter.handler === true,
    JSON.stringify({ before: resume.shortBefore, after: resume.shortAfter }));
  check("returning to the tab never calls requestMIDIAccess while permission is prompt or denied",
    resume.promptStart === 0 && resume.promptAfter.requests === 0
      && resume.promptAfter.isConnect === true && resume.promptAfter.hasAccess === false
      && resume.deniedStart === 0 && resume.deniedAfter.requests === 0
      && resume.deniedAfter.blocked === true,
    JSON.stringify({ promptStart: resume.promptStart, promptAfter: resume.promptAfter, deniedStart: resume.deniedStart, deniedAfter: resume.deniedAfter }));

  async function loadDebug() {
    function fakeMidiBootstrap(mode) {
      function makeInput(id, name, manufacturer, state) {
        return {
          id, name, manufacturer: manufacturer || "", type: "input",
          state: state || "connected",
          connection: "closed",
          _handler: null,
          get onmidimessage() { return this._handler; },
          set onmidimessage(fn) { this._handler = fn; },
          open() { this.connection = "open"; return Promise.resolve(this); },
          close() { this.connection = "closed"; }
        };
      }
      function makeOutput(id, name) {
        return { id, name, type: "output", state: "connected", connection: "closed", manufacturer: "" };
      }
      function makeAccess() {
        const inputs = new Map();
        const outputs = new Map();
        const access = {
          inputs, outputs, onstatechange: null, sysexEnabled: false, _listeners: [],
          addEventListener(type, fn) { if (type === "statechange") this._listeners.push(fn); },
          removeEventListener(type, fn) { this._listeners = this._listeners.filter((f) => f !== fn); },
          dispatch(port) {
            const ev = { port, type: "statechange" };
            if (typeof this.onstatechange === "function") this.onstatechange(ev);
            this._listeners.slice().forEach((fn) => fn(ev));
          }
        };
        return access;
      }
      const access = makeAccess();
      window.__fakeMidi = { requestCount: 0, access, makeInput, makeOutput };
      if (mode === "with-input") {
        const input = makeInput("in1", "GarageKey Mini", "Miditech", "connected");
        access.inputs.set("in1", input);
        const output = makeOutput("out1", "GarageKey Mini");
        access.outputs.set("out1", output);
        window.__fakeMidi.input = input;
      }
      navigator.requestMIDIAccess = () => {
        window.__fakeMidi.requestCount++;
        return Promise.resolve(window.__fakeMidi.access);
      };
      const q = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) =>
        d && d.name === "midi"
          ? Promise.resolve({ state: "granted", onchange: null, addEventListener() {}, removeEventListener() {} })
          : q(d);
    }
    async function openPage(mode, hash) {
      const p = await browser.newPage();
      p.on("pageerror", (err) => jsErrors.push(String(err)));
      await p.evaluateOnNewDocument(() => { try { localStorage.removeItem("aplus.pane.v1"); localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.color.v1"); } catch (e) {} });
      await p.evaluateOnNewDocument(fakeMidiBootstrap, mode || "empty");
      await p.goto(URL + (hash || ""), { waitUntil: "domcontentloaded", timeout: 15000 });
      await p.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.play.state().steps > 0 && document.querySelector("#keyboard .key"), { timeout: 8000 });
      await openPlaySheet(p, "test");
      await new Promise((r) => setTimeout(r, 80));
      return p;
    }
    function panelInfo(page) {
      return page.evaluate(() => {
        const panel = document.getElementById("debug-panel");
        const help = document.getElementById("panel-help");
        const stats = document.getElementById("panel-stats");
        const log = document.getElementById("panel-log");
        const sw = document.getElementById("pane-switch");
        const st = document.getElementById("status");
        const kb = document.getElementById("kb-scroll");
        const body = document.getElementById("debug-body");
        const summary = document.getElementById("debug-summary");
        const lastNote = document.querySelector(".now-card");
        const midiLog = document.getElementById("log");
        const text = ((summary && summary.innerText || "") + " " + (body && body.innerText || "")).replace(/\s+/g, " ").trim();
        const selected = sw && [...sw.querySelectorAll('[role="tab"]')].find((t) => t.getAttribute("aria-selected") === "true");
        const visible = (el) => !!(el && !el.hidden && el.getBoundingClientRect().height > 0);
        return {
          pane: window.__pfTest.debug.pane(),
          selected: selected ? selected.textContent.trim() : "",
          switchVisible: visible(sw),
          switchRole: sw ? sw.getAttribute("role") : null,
          tabCount: sw ? sw.querySelectorAll('[role="tab"]').length : 0,
          linkVisible: !!document.getElementById("btn-troubleshoot"),
          showLogVisible: !!document.getElementById("btn-log"),
          open: window.__pfTest.debug.isOpen(),
          statsVisible: visible(stats),
          logVisible: visible(log),
          helpVisible: visible(help),
          lastNoteVisible: !!(lastNote && lastNote.getBoundingClientRect().height > 0 && !stats.hidden),
          logControls: !!(log && !log.hidden && document.getElementById("filter-rt") && document.getElementById("btn-clear")),
          midiLogVisible: !!(midiLog && midiLog.getBoundingClientRect().height > 0 && !log.hidden),
          panelVisible: visible(help) && visible(panel),
          text,
          statusTop: Math.round(st.getBoundingClientRect().top),
          statusH: Math.round((document.getElementById("play-midi") || st).getBoundingClientRect().height),
          kbTop: Math.round(kb.getBoundingClientRect().top),
          kbBottom: Math.round(kb.getBoundingClientRect().bottom),
          switchTop: sw ? Math.round(sw.getBoundingClientRect().top) : null,
          panelTop: help && !help.hidden ? Math.round(help.getBoundingClientRect().top) : null,
          stageH: Math.round(document.getElementById("pane-stage").getBoundingClientRect().height),
          report: window.__pfTest.debug.report()
        };
      });
    }

    // Default is Stats. Switching to Help, Log, then back must not move status, keyboard, or the switch.
    const pLink = await openPage("empty");
    const before = await panelInfo(pLink);
    await pLink.evaluate(() => document.getElementById("tab-help").click());
    await new Promise((r) => setTimeout(r, 50));
    const opened = await panelInfo(pLink);
    // Phone portrait (the browser's default viewport is 412×915, touch): the report must scroll inside the pane.
    const helpScroll = await pLink.evaluate(() => {
      const el = document.getElementById("debug-body");
      const start = el.scrollTop;
      el.scrollTop = start + Math.min(80, Math.max(1, el.scrollHeight - el.clientHeight));
      const after = el.scrollTop;
      el.scrollTop = start;
      return { scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, start, after };
    });
    await pLink.evaluate(() => document.getElementById("tab-log").click());
    await new Promise((r) => setTimeout(r, 50));
    const onLog = await panelInfo(pLink);
    await pLink.evaluate(() => {
      const ev = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true });
      document.getElementById("pane-switch").dispatchEvent(ev);
    });
    await new Promise((r) => setTimeout(r, 50));
    const afterArrow = await panelInfo(pLink);
    await pLink.close();

    // #debug opens the panel with a connected device and lists inputs.
    const pHash = await openPage("with-input", "#debug");
    const hashed = await panelInfo(pHash);
    await pHash.close();

    // Copy report includes the inputs count; statechange updates the open panel.
    const pLive = await openPage("empty");
    await pLive.evaluate(() => window.__pfTest.debug.open());
    await new Promise((r) => setTimeout(r, 50));
    const emptyOpen = await panelInfo(pLive);
    const copied = await pLive.evaluate(() => {
      window.__copied = null;
      if (navigator.clipboard) {
        navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve(); };
      }
      document.getElementById("btn-debug-copy").click();
      return window.__copied || window.__pfTest.debug.report();
    });
    await pLive.evaluate(() => {
      const input = window.__fakeMidi.makeInput("in1", "GarageKey Mini", "Miditech", "connected");
      window.__fakeMidi.input = input;
      window.__fakeMidi.access.inputs.set("in1", input);
      window.__fakeMidi.access.dispatch(input);
    });
    await new Promise((r) => setTimeout(r, 300)); // statechange debounce 200ms
    const afterChange = await panelInfo(pLive);
    await pLive.close();

    return { before, opened, onLog, afterArrow, hashed, emptyOpen, copied, afterChange, helpScroll };
  }
  const dbg = await loadDebug();
  console.log("DEBUG", JSON.stringify({
    before: { ...dbg.before, report: undefined, text: (dbg.before.text || "").slice(0, 80) },
    opened: { ...dbg.opened, report: undefined, text: (dbg.opened.text || "").slice(0, 200) },
    hashed: { ...dbg.hashed, report: undefined, text: (dbg.hashed.text || "").slice(0, 200) },
    emptyOpen: { ...dbg.emptyOpen, report: undefined, text: (dbg.emptyOpen.text || "").slice(0, 160) },
    copiedHead: (dbg.copied || "").split("\\n").slice(0, 12).join(" | "),
    afterChange: { ...dbg.afterChange, report: undefined, text: (dbg.afterChange.text || "").slice(0, 200) }
  }));
  check("Stats is the default section of the switch",
    dbg.before.pane === "stats" && dbg.before.selected === "Stats"
      && dbg.before.switchVisible === true && dbg.before.switchRole === "tablist"
      && dbg.before.tabCount === 3
      && dbg.before.statsVisible === true && dbg.before.lastNoteVisible === true
      && dbg.before.helpVisible === false && dbg.before.logVisible === false
      && dbg.before.open === false && dbg.before.linkVisible === false
      && dbg.before.showLogVisible === false,
    JSON.stringify({ before: { pane: dbg.before.pane, selected: dbg.before.selected, stats: dbg.before.statsVisible, help: dbg.before.helpVisible, link: dbg.before.linkVisible, showLog: dbg.before.showLogVisible } }));
  check("troubleshooting panel opens via #debug and lists fake MIDI inputs",
    dbg.hashed.open === true && dbg.hashed.panelVisible === true
      && dbg.hashed.pane === "help" && dbg.hashed.selected === "Help"
      && /Devices/i.test(dbg.hashed.text) && /GarageKey Mini/.test(dbg.hashed.text)
      && /Keyboard connected: GarageKey Mini/i.test(dbg.hashed.text)
      && /Inputs \(1\)/.test(dbg.hashed.report)
      && /Miditech/.test(dbg.hashed.text)
      && /Outputs \(1\)/.test(dbg.hashed.report)
      && /^Connection$/m.test(dbg.hashed.report)
      && /^Browser$/m.test(dbg.hashed.report)
      && /Sound profile:/.test(dbg.hashed.report)
      && /Sound profile/i.test(dbg.hashed.text)
      && /Small speaker|Full range/.test(dbg.hashed.report),
    JSON.stringify({ pane: dbg.hashed.pane, text: dbg.hashed.text.slice(0, 240), report: (dbg.hashed.report || "").split("\\n").slice(0, 16) }));
  check("troubleshooting Copy report includes the inputs count",
    typeof dbg.copied === "string" && /Inputs \(0\)/.test(dbg.copied)
      && /Browser sees no MIDI keyboard/.test(dbg.copied)
      && /^Devices$/m.test(dbg.copied)
      && /^Connection$/m.test(dbg.copied)
      && /^Browser$/m.test(dbg.copied)
      && /Web MIDI support:/.test(dbg.copied)
      && /Permission:/.test(dbg.copied)
      && /Sound profile: (Small speaker|Full range)$/m.test(dbg.copied),
    (dbg.copied || "").slice(0, 400));
  // Scan now / Copy report: no stuck hover border after a touch tap, and Copied keeps Copy report's size.
  await section("Help buttons", async () => {
    const p = await browser.newPage();
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await p.goto(URL + "?play=1", { waitUntil: "networkidle0" });
    await p.tap("#play-menu-test");
    await new Promise((r) => setTimeout(r, 300));
    await p.tap("#tab-help");
    await new Promise((r) => setTimeout(r, 400));
    const look = (id) => p.evaluate((id) => {
      const b = document.getElementById(id);
      const r = b.getBoundingClientRect();
      const probe = document.createElement("span");
      probe.style.color = "var(--border)";
      document.body.appendChild(probe);
      const border = getComputedStyle(probe).color;
      probe.remove();
      return { text: b.textContent, border: getComputedStyle(b).borderTopColor, rest: border, w: r.width, h: r.height };
    }, id);
    await p.tap("#btn-debug-scan");
    await new Promise((r) => setTimeout(r, 500));
    const scan = await look("btn-debug-scan");
    const copyBefore = await look("btn-debug-copy");
    await p.evaluate(() => {
      if (navigator.clipboard) navigator.clipboard.writeText = () => Promise.resolve();
    });
    await p.tap("#btn-debug-copy");
    await new Promise((r) => setTimeout(r, 500));
    const copyAfter = await look("btn-debug-copy");
    check("Help: Scan now and Copy report borders return to rest after a touch tap, and Copied keeps Copy report's exact size",
      scan.border === scan.rest
        && copyBefore.text === "Copy report" && copyAfter.text === "Copied"
        && copyAfter.border === copyAfter.rest
        && copyAfter.w === copyBefore.w && copyAfter.h === copyBefore.h,
      JSON.stringify({ scan, copyBefore, copyAfter }));
    await p.close();
  });

  check("troubleshooting panel updates when a statechange adds an input",
    /Inputs \(0\)/.test(dbg.emptyOpen.report)
      && /Browser sees no MIDI keyboard/.test(dbg.emptyOpen.report)
      && /GarageKey Mini/.test(dbg.afterChange.text)
      && /Keyboard connected: GarageKey Mini/.test(dbg.afterChange.report)
      && /Inputs \(1\)/.test(dbg.afterChange.report)
      && /State change:/.test(dbg.afterChange.text),
    JSON.stringify({ empty: (dbg.emptyOpen.report || "").split("\\n").slice(0, 14), after: dbg.afterChange.text.slice(0, 240) }));
  check("the Log tab shows the MIDI log and its controls",
    dbg.onLog.pane === "log" && dbg.onLog.selected === "Log"
      && dbg.onLog.logVisible === true && dbg.onLog.midiLogVisible === true
      && dbg.onLog.logControls === true
      && dbg.onLog.statsVisible === false && dbg.onLog.helpVisible === false,
    JSON.stringify({ onLog: { pane: dbg.onLog.pane, logVisible: dbg.onLog.logVisible, controls: dbg.onLog.logControls } }));
  check("switching Stats, Log, and Help does not move the keyboard or the switch",
    dbg.before.kbTop === dbg.opened.kbTop
      && dbg.before.kbTop === dbg.onLog.kbTop
      && dbg.before.switchTop === dbg.opened.switchTop
      && dbg.before.switchTop === dbg.onLog.switchTop
      && dbg.opened.stageH === dbg.before.stageH
      && dbg.onLog.stageH === dbg.before.stageH
      && dbg.opened.panelTop != null && dbg.opened.panelTop < dbg.before.kbTop
      && dbg.before.switchTop < dbg.before.kbTop
      && dbg.before.kbTop > 0
      && dbg.opened.open === true && dbg.opened.panelVisible === true
      && /Devices/i.test(dbg.opened.text) && /Browser sees no MIDI keyboard/i.test(dbg.opened.text)
      && dbg.afterArrow.pane === "help" && dbg.afterArrow.selected === "Help",
    JSON.stringify({ before: { statusTop: dbg.before.statusTop, statusH: dbg.before.statusH, kbTop: dbg.before.kbTop, switchTop: dbg.before.switchTop, stageH: dbg.before.stageH }, opened: { statusTop: dbg.opened.statusTop, kbTop: dbg.opened.kbTop, switchTop: dbg.opened.switchTop, stageH: dbg.opened.stageH, panelTop: dbg.opened.panelTop }, onLog: { statusTop: dbg.onLog.statusTop, switchTop: dbg.onLog.switchTop, stageH: dbg.onLog.stageH }, afterArrow: { pane: dbg.afterArrow.pane } }));

  check("Help report scrolls on a phone",
    dbg.helpScroll.scrollHeight > dbg.helpScroll.clientHeight && dbg.helpScroll.after > dbg.helpScroll.start,
    JSON.stringify(dbg.helpScroll));

  // The range card (everything below the status box) must not shift as states change.
  const DOTS = '<span class="dots"><span>.</span><span>.</span><span>.</span></span>';
  const layoutStates = [
    ["checking", "", "status is-warn", "Checking for MIDI" + DOTS],
    ["button", "", "status is-connect", "Tap to connect MIDI keyboard"],
    ["waiting", "", "status is-warn", "Waiting for permission" + DOTS + "<br>Tap <strong>Allow</strong> if asked."],
    ["connected", "has-access is-connected", "status is-ok", "Connected: <strong>Digital Piano</strong>"],
    ["denied", "blocked", "status is-err", "MIDI isn't allowed for this site.<br>Allow MIDI in the browser's site settings."],
    ["no-answer", "", "status is-err", "No answer from the browser.<br><button type=\"button\" class=\"reload-link\">Reload</button> to try again."],
    ["no-keyboard", "has-access", "status is-warn", "Connect a MIDI keyboard"],
    ["scanning", "has-access", "status is-warn", "Scanning" + DOTS]
  ];
  async function measureBelow(w, h, mobile) {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: !!mobile, hasTouch: !!mobile });
    await p.evaluateOnNewDocument(() => { try { localStorage.removeItem("aplus.pane.v1"); localStorage.removeItem("aplus.sound.v1"); localStorage.removeItem("aplus.color.v1"); } catch (e) {} });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    await new Promise((r) => setTimeout(r, 200));
    const info = await p.evaluate((states) => {
      if (window.__pfTest && window.__pfTest.play) window.__pfTest.play.sheetTab("test");
      const st = document.getElementById("status");
      const msg = st.querySelector(".msg");
      const prev = {
        body: document.body.className,
        status: st.className,
        html: msg.innerHTML,
        role: st.getAttribute("role"),
        tab: st.getAttribute("tabindex"),
        cursor: st.style.cursor,
        aria: st.getAttribute("aria-label")
      };
      const tops = {};
      const heights = {};
      states.forEach((s) => {
        document.body.className = ("mode-play " + s[1]).trim();
        st.className = s[2];
        msg.innerHTML = s[3];
        if (s[0] === "button") {
          st.setAttribute("role", "button");
          st.setAttribute("tabindex", "0");
        } else {
          st.setAttribute("role", "status");
          st.removeAttribute("tabindex");
        }
        if (window.__pfTest.syncPlayMidi) window.__pfTest.syncPlayMidi();
        tops[s[0]] = Math.round(document.getElementById("kb-scroll").getBoundingClientRect().top);
        const box = document.getElementById("play-midi");
        heights[s[0]] = Math.round((box || st).getBoundingClientRect().height);
      });
      document.body.className = prev.body;
      st.className = prev.status;
      msg.innerHTML = prev.html;
      if (prev.role) st.setAttribute("role", prev.role); else st.removeAttribute("role");
      if (prev.tab) st.setAttribute("tabindex", prev.tab); else st.removeAttribute("tabindex");
      st.style.cursor = prev.cursor;
      if (prev.aria) st.setAttribute("aria-label", prev.aria); else st.removeAttribute("aria-label");
      return { tops, heights, vw: window.innerWidth, vh: window.innerHeight };
    }, layoutStates);
    await p.close();
    return info;
  }
  const belowViewports = [
    ["portrait-412", 412, 915, true],
    ["portrait-360", 360, 800, true],
    ["portrait-320", 320, 680, true],
    ["landscape-915x412", 915, 412, true],
    ["desktop-1280", 1280, 800, false]
  ];
  for (const [name, w, h, mobile] of belowViewports) {
    const info = await measureBelow(w, h, mobile);
    const tops = Object.values(info.tops);
    const heights = Object.values(info.heights);
    const topsEqual = tops.length === 8 && tops.every((v) => v === tops[0] && v > 0);
    const heightsVisible = heights.length === 8 && heights.every((v) => v > 0);
    console.log("BELOW " + name, JSON.stringify(info));
    check("keyboard top stays put across status states at " + name,
      topsEqual && heightsVisible,
      JSON.stringify(info));
  }

  const portLay = await layoutInfo(page);
  console.log("LAYOUT portrait", JSON.stringify(portLay));
  check("portrait keys stay within the Play height cap and sit on a full-width row",
    portLay.kb.h > 80 && portLay.kb.h <= Math.ceil(915 * 0.33) + 2 && portLay.kb.w > 300,
    JSON.stringify(portLay.kb));
  check("portrait black keys have height", portLay.blackCount >= 5 && Math.abs(portLay.blackH / portLay.whiteH - 0.633) < 0.05,
    JSON.stringify({ blackCount: portLay.blackCount, blackH: portLay.blackH, whiteH: portLay.whiteH }));

  await page.evaluate(() => window.__pfTest.feed([0x90, 60, 100]));
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await new Promise((r) => setTimeout(r, 50));
  let st = await page.evaluate(() => window.__pfTest.getState());
  check("C4 note-on held", st.held["60"] && st.held["60"].vel === 100, JSON.stringify(st.held));
  check("last note is C4 / 60 / vel 100 / ch 1",
    st.last && st.last.name === "C4" && st.last.note === 60 && st.last.vel === 100 && st.last.ch === 1,
    JSON.stringify(st.last));
  const held60 = await page.evaluate(() => {
    const el = document.querySelector("[data-note='60']");
    return el ? el.classList.contains("held") : false;
  });
  check("key 60 has .held", held60);
  const pressColors = await page.evaluate(() => {
    function rgbList(text) {
      const out = [];
      let m;
      const re = /rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)/g;
      while ((m = re.exec(text))) {
        if (!(+m[1] === 0 && +m[2] === 0 && +m[3] === 0)) {
          out.push({ r: +m[1], g: +m[2], b: +m[3] });
        }
      }
      // Chrome serializes color-mix() stops as color(srgb …) in 0–1 units.
      const re2 = /color\(srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/g;
      while ((m = re2.exec(text))) {
        out.push({
          r: Math.round(+m[1] * 255),
          g: Math.round(+m[2] * 255),
          b: Math.round(+m[3] * 255)
        });
      }
      return out;
    }
    function hue(c) {
      const r = c.r / 255, g = c.g / 255, b = c.b / 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
      if (d < 1e-6) return { h: 0, s: 0 };
      const s = d / max;
      let h;
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = h * 60;
      if (h < 0) h += 360;
      return { h, s };
    }
    function isAccent(c) {
      const { h, s } = hue(c);
      return s >= 0.25 && h >= 15 && h <= 55 && c.r >= 140;
    }
    function pack(el) {
      const cs = getComputedStyle(el);
      const after = getComputedStyle(el, "::after");
      const bg = (cs.backgroundImage + " " + cs.backgroundColor).trim();
      const afterBg = (after.backgroundImage + " " + after.backgroundColor).trim();
      const visible = parseFloat(after.opacity) > 0.5 ? afterBg : bg;
      return {
        bg,
        afterBg,
        afterOpacity: parseFloat(after.opacity),
        colors: rgbList(visible)
      };
    }
    const held = document.querySelector("[data-note='60']");
    const idle = document.querySelector("[data-note='62']");
    return {
      held: pack(held),
      idle: pack(idle),
      heldClass: held && held.className
    };
  });
  const heldFill = pressColors.held.bg + " @ " + pressColors.held.afterBg + " op=" + pressColors.held.afterOpacity;
  const idleFill = pressColors.idle.bg + " @ " + pressColors.idle.afterBg + " op=" + pressColors.idle.afterOpacity;
  check("pressed white key background differs from unpressed and has the accent hue",
    heldFill !== idleFill
      && pressColors.held.afterOpacity >= 0.9
      && pressColors.held.colors.some((c) => {
        const r = c.r / 255, g = c.g / 255, b = c.b / 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
        if (d < 1e-6 || d / max < 0.25 || c.r < 140) return false;
        let h;
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h = h * 60;
        if (h < 0) h += 360;
        return h >= 15 && h <= 55;
      }),
    JSON.stringify(pressColors));
  check("readout shows C4", await page.evaluate(() => document.getElementById("last-name").textContent) === "C4");
  check("held count is 1", st.heldCount === 1, String(st.heldCount));
  check("log has at least 1 row", st.logLength >= 1, String(st.logLength));
  check("log decodes note on C4", st.log.some((r) => /Note on C4 \(60\) vel 100 ch 1/.test(r.decoded)),
    st.log.map((r) => r.decoded).join(" | "));
  check("latency samples recorded after note-on", st.latencySamples > 0, String(st.latencySamples));

  await page.evaluate(() => window.__pfTest.feed([0x90, 60, 0]));
  await new Promise((r) => setTimeout(r, 30));
  st = await page.evaluate(() => window.__pfTest.getState());
  check("C4 released by 0x90 vel 0", !st.held["60"] && st.heldCount === 0, JSON.stringify(st.held));
  const unheld60 = await page.evaluate(() => {
    const el = document.querySelector("[data-note='60']");
    return el ? !el.classList.contains("held") : false;
  });
  check("key 60 no longer .held", unheld60);

  await page.evaluate(() => window.__pfTest.feed([0x90, 64, 80]));
  await new Promise((r) => setTimeout(r, 20));
  await page.evaluate(() => window.__pfTest.feed([0x80, 64, 40]));
  await new Promise((r) => setTimeout(r, 20));
  st = await page.evaluate(() => window.__pfTest.getState());
  check("E4 released by 0x80", !st.held["64"], JSON.stringify(st.held));
  check("seen high stays at E4 (64) after release", st.seenHigh === 64, String(st.seenHigh));

  await page.evaluate(() => {
    const t = performance.now();
    window.__pfTest.feed([0x90, 60, 96], t);
    window.__pfTest.feed([0x90, 64, 88], t + 1);
    window.__pfTest.feed([0x90, 67, 110], t + 2);
    window.__pfTest.feed([0x90, 71, 70], t + 3);
    window.__pfTest.feed([0xb0, 64, 127], t + 4);
  });
  await new Promise((r) => setTimeout(r, 80));
  st = await page.evaluate(() => window.__pfTest.getState());
  check("chord of 4 notes held", st.heldCount === 4, String(st.heldCount));
  check("sustain on", st.sustainOn === true);
  check("sustain indicator says on", await page.evaluate(() => document.getElementById("sustain").textContent) === "on");
  check("seen low C4 (60)", st.seenLow === 60, String(st.seenLow));

  const portrait = await shot(page, "portrait-412x915.png", 412, 915);
  st = await page.evaluate(() => window.__pfTest.getState());
  check("after portrait shot, 4 notes still held", st.heldCount === 4, String(st.heldCount));

  const landscape = await shot(page, "landscape-915x412.png", 915, 412);
  st = await page.evaluate(() => window.__pfTest.getState());
  check("after landscape resize, 4 notes still held", st.heldCount === 4, String(st.heldCount));
  const lit = await page.evaluate(() =>
    ["60", "64", "67", "71"].every((n) => {
      const el = document.querySelector("[data-note='" + n + "']");
      return el && el.classList.contains("held");
    })
  );
  check("chord keys still lit after resize", lit);

  const landLay = await layoutInfo(page);
  console.log("LAYOUT landscape", JSON.stringify(landLay));
  check("landscape keyboard is tall enough", landLay.kb.h >= 110, JSON.stringify(landLay.kb));
  check("landscape black keys visible", landLay.blackCount >= 5 && landLay.blackH >= 60 && landLay.blackW >= 8,
    JSON.stringify({ blackCount: landLay.blackCount, blackH: landLay.blackH, blackW: landLay.blackW, whiteH: landLay.whiteH }));

  const songKeysBefore = await page.evaluate(() => [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note));
  await page.evaluate(() => window.__pfTest.feed([0x90, 24, 90]));
  await new Promise((r) => setTimeout(r, 40));
  st = await page.evaluate(() => window.__pfTest.getState());
  const c1dom = await page.evaluate(() => !!document.querySelector("#keyboard .key[data-note='24']"));
  check("out-of-range C1 is recorded but does not add a key to the song-range piano",
    st.seenLow === 24 && st.held["24"] && c1dom === false
      && JSON.stringify(await page.evaluate(() => [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note))) === JSON.stringify(songKeysBefore),
    JSON.stringify({ seenLow: st.seenLow, held: !!st.held["24"], c1dom, keys: songKeysBefore.length }));
  check("seen low now C1 (24)", st.seenLow === 24, String(st.seenLow));

  await page.evaluate(() => window.__pfTest.feed([0x90, 84, 90]));
  await new Promise((r) => setTimeout(r, 40));
  st = await page.evaluate(() => window.__pfTest.getState());
  const c6dom = await page.evaluate(() => !!document.querySelector("#keyboard .key[data-note='84']"));
  check("out-of-range C6 is recorded but does not add a key to the song-range piano",
    st.seenHigh === 84 && c6dom === false, JSON.stringify({ seenHigh: st.seenHigh, c6dom }));

  await page.evaluate(() => document.getElementById("btn-reset-range").click());
  await new Promise((r) => setTimeout(r, 40));
  st = await page.evaluate(() => window.__pfTest.getState());
  check("reset returns the internal visible range to 48-72", st.visibleLow === 48 && st.visibleHigh === 72,
    JSON.stringify({ low: st.visibleLow, high: st.visibleHigh }));
  const keysAfterReset = await page.evaluate(() => [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note));
  check("reset does not change the song-range piano",
    keysAfterReset.length === songKeysBefore.length
      && Math.min(...keysAfterReset) === Math.min(...songKeysBefore)
      && Math.max(...keysAfterReset) === Math.max(...songKeysBefore),
    JSON.stringify({ before: [songKeysBefore[0], songKeysBefore.at(-1), songKeysBefore.length], after: [keysAfterReset[0], keysAfterReset.at(-1), keysAfterReset.length] }));

  const beforeFilter = await page.evaluate(() => window.__pfTest.getState().logLength);
  await page.evaluate(() => {
    window.__pfTest.feed([0xfe]);
    window.__pfTest.feed([0xf8]);
  });
  await new Promise((r) => setTimeout(r, 20));
  const afterFilter = await page.evaluate(() => window.__pfTest.getState().logLength);
  check("clock/sensing hidden when filter on", afterFilter === beforeFilter, "before=" + beforeFilter + " after=" + afterFilter);
  await page.evaluate(() => {
    const cb = document.getElementById("filter-rt");
    cb.checked = false;
    cb.dispatchEvent(new Event("change", { bubbles: true }));
    window.__pfTest.feed([0xfe]);
    window.__pfTest.feed([0xf8]);
  });
  await new Promise((r) => setTimeout(r, 20));
  st = await page.evaluate(() => window.__pfTest.getState());
  check("clock/sensing logged when filter off", st.logLength >= afterFilter + 2,
    "before=" + afterFilter + " after=" + st.logLength);
  check("decoded clock and active sensing",
    st.log.some((r) => r.decoded === "Clock") && st.log.some((r) => r.decoded === "Active sensing"));

  await page.evaluate(() => document.getElementById("btn-clear").click());
  st = await page.evaluate(() => window.__pfTest.getState());
  check("clear log empties it", st.logLength === 0);


  // Play view: falling notes and lit keys, wait mode.
  await section("Play view", async () => {
    const p = await browser.newPage();
    p.on("pageerror", (err) => jsErrors.push(String(err)));
    await p.evaluateOnNewDocument(() => { try { localStorage.removeItem("aplus.mode.v1"); localStorage.removeItem("aplus.playsheet.tab.v1"); localStorage.removeItem("aplus.playsheet.tab.v2"); } catch (e) {} });
    await p.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
    const ps = () => p.evaluate(() => window.__pfTest.play.state());
    const feed = (n) => p.evaluate((n) => { window.__pfTest.feed([0x90, n, 100]); window.__pfTest.feed([0x80, n, 0]); }, n);
    const selectPlaySong = (song) => p.evaluate((song) => {
      const opt = document.querySelector('#play-song [role="option"][data-value="' + song + '"]');
      if (opt) opt.click();
    }, song);
    const bootPlay = await p.evaluate(() => {
      const kb = document.getElementById("kb-scroll").getBoundingClientRect();
      return {
        playMode: document.body.classList.contains("mode-play"),
        sheetOpen: !!(window.__pfTest.play.state().sheetOpen),
        kbTop: Math.round(kb.top),
        kbH: Math.round(kb.height),
        vh: window.innerHeight
      };
    });
    check("play: the app boots in Play with the piano at the bottom",
      bootPlay.playMode === true && bootPlay.kbH > 80 && bootPlay.kbTop > bootPlay.vh * 0.4,
      JSON.stringify(bootPlay));
    await p.waitForFunction(() => window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    await p.evaluate(() => window.__pfTest.play.sheetTab("music"));
    const opts = await p.evaluate(() => ({
      songs: [...document.querySelectorAll("#play-song [role=\"option\"]")].map((o) => o.getAttribute("data-value")),
      songLabels: [...document.querySelectorAll("#play-song [role=\"option\"]")].map((o) => o.textContent),
      rungs: [...document.querySelectorAll("#play-rung option")].map((o) => o.value),
      lowerHidden: !(document.getElementById("panel-stats") && document.getElementById("panel-stats").getBoundingClientRect().height > 0),
    }));
    check("play: song picker lists the catalog", opts.songs.includes("mary-had-a-little-lamb") && opts.songs.includes("over-in-the-meadow"), opts.songs.join(","));
    const pickScores = opts.songLabels.map((t) => +((t.match(/ · (\d+\.\d)$/) || [])[1]));
    check("play: song picker lists Row, Row, Row Your Boat and Itsy Bitsy Spider, easiest first by score, with no level labels",
      opts.songs.join(",") === "mary-had-a-little-lamb,over-in-the-meadow,itsy-bitsy-spider,row-your-boat"
        && pickScores.every((v, i) => Number.isFinite(v) && (i === 0 || v >= pickScores[i - 1]))
        && opts.songLabels.every((t) => !/beginner|easy|intermediate|advanced|level|grade/i.test(t)),
      JSON.stringify(opts.songLabels));
    const songPick = await p.evaluate(() => {
      const list = document.getElementById("play-song");
      const opts = [...list.querySelectorAll('[role="option"]')];
      const selected = opts.find((o) => o.getAttribute("aria-selected") === "true");
      const r = (el) => el.getBoundingClientRect();
      const lr = r(list), sr = selected ? r(selected) : null;
      const tempo = r(document.querySelector(".play-tempo-row"));
      const actions = r(document.querySelector(".play-actions"));
      const overflow = getComputedStyle(list).overflowY;
      return {
        role: list.getAttribute("role"),
        label: list.getAttribute("aria-label"),
        tab: list.tabIndex,
        ids: opts.map((o) => o.getAttribute("data-value")),
        selected: selected ? selected.getAttribute("data-value") : null,
        selectedInView: !!(sr && sr.top >= lr.top - 1 && sr.bottom <= lr.bottom + 1),
        state: window.__pfTest.play.state().song,
        overflow,
        fillsGap: lr.top >= document.querySelector(".play-sheet-chrome").getBoundingClientRect().bottom - 1 && lr.bottom <= document.getElementById("play-challenge").getBoundingClientRect().top + 1 && tempo.top >= document.getElementById("play-challenge").getBoundingClientRect().bottom - 1 && tempo.bottom <= actions.top + 1 && lr.height > 80
      };
    });
    check("play: song list defaults to the first catalog song, sits under the panel header above the settings, with the selection in view",
      songPick.role === "listbox" && songPick.label === "Song." && songPick.tab === 0
        && songPick.selected === "mary-had-a-little-lamb" && songPick.state === "mary-had-a-little-lamb"
        && songPick.selectedInView && /auto|scroll/.test(songPick.overflow) && songPick.fillsGap,
      JSON.stringify(songPick));
    await selectPlaySong("over-in-the-meadow");
    await p.waitForFunction(() => window.__pfTest.play.state().song === "over-in-the-meadow" && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    const songClick = await p.evaluate(() => {
      const list = document.getElementById("play-song");
      const opts = [...list.querySelectorAll('[role="option"]')];
      const selected = opts.find((o) => o.getAttribute("aria-selected") === "true");
      const lr = list.getBoundingClientRect(), sr = selected.getBoundingClientRect();
      return {
        selected: selected.getAttribute("data-value"),
        ariaCount: opts.filter((o) => o.getAttribute("aria-selected") === "true").length,
        inView: sr.top >= lr.top - 1 && sr.bottom <= lr.bottom + 1,
        active: list.getAttribute("aria-activedescendant") === selected.id
      };
    });
    check("play: choosing a song in the list selects only that song, keeps it in view, and loads it",
      songClick.selected === "over-in-the-meadow" && songClick.ariaCount === 1 && songClick.inView && songClick.active,
      JSON.stringify(songClick));
    await p.evaluate(() => {
      document.getElementById("play-song").focus();
      document.getElementById("play-song").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    await p.waitForFunction(() => window.__pfTest.play.state().song === "mary-had-a-little-lamb" && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    const songKey = await p.evaluate(() => {
      const selected = document.querySelector('#play-song [role="option"][aria-selected="true"]');
      return { selected: selected && selected.getAttribute("data-value"), state: window.__pfTest.play.state().song };
    });
    const rowStyle = () => p.evaluate(() => {
      const probe = document.createElement("span");
      document.body.appendChild(probe);
      const tok = (v) => { probe.style.backgroundColor = ""; probe.style.backgroundColor = v; return getComputedStyle(probe).backgroundColor; };
      probe.style.color = "var(--text)";
      const text = getComputedStyle(probe).color;
      const accent = tok("var(--accent)"), elev = tok("var(--bg-elev)"), soft = tok("var(--accent-soft)");
      probe.remove();
      const list = [...document.querySelectorAll(".play-song-list")].find((l) => !l.hidden);
      const sel = list.querySelector('[role="option"][aria-selected="true"]');
      const other = list.querySelector('[role="option"]:not([aria-selected="true"])');
      const st = getComputedStyle(sel);
      const rc = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.right, r.top, r.height].map((v) => Math.round(v * 10) / 10).join(","); };
      const lr = list.getBoundingClientRect();
      const sr = sel.getBoundingClientRect();
      return {
        fill: window.__pfTest.color.fill(), accent, elev, soft, text,
        bg: st.backgroundColor, color: st.color, shadow: st.boxShadow, weight: st.fontWeight,
        otherBg: other ? getComputedStyle(other).backgroundColor : null,
        selRect: rc(sel), otherRect: other ? rc(other) : null,
        inside: sr.left >= lr.left + 1 && sr.right <= lr.right - 1,
        toggleBg: getComputedStyle(document.getElementById("play-toggle")).backgroundColor
      };
    });
    await p.evaluate(() => { window.__pfTest.play.sheetTab("music"); window.__pfTest.color.setFill("plain", true); });
    const rowPlain = await rowStyle();
    await p.evaluate(() => window.__pfTest.color.setFill("tinted", true));
    const rowTinted = await rowStyle();
    await p.evaluate(() => window.__pfTest.color.setFill("plain", true));
    const rowOutlined = (x) => x.shadow.includes(x.accent) && x.shadow.includes("inset") && x.color === x.text && x.weight === "650";
    check("play: selected song row uses the colored outline, bright text, and Plain / Tinted fill like the pill toggles, stays inside the list, and Play stays solid",
      rowPlain.fill === "plain" && rowOutlined(rowPlain) && rowPlain.bg === rowPlain.elev && rowPlain.inside
        && rowTinted.fill === "tinted" && rowOutlined(rowTinted) && rowTinted.bg === rowTinted.elev && rowTinted.otherBg === "rgba(0, 0, 0, 0)" && rowTinted.inside
        && rowPlain.selRect === rowTinted.selRect && rowPlain.toggleBg === rowPlain.accent && rowTinted.toggleBg === rowTinted.accent,
      JSON.stringify({ rowPlain, rowTinted }));
    await p.evaluate(() => {
      document.getElementById("play-song").focus();
      document.getElementById("play-song").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    check("play: Home in the song list selects the first song from the keyboard",
      songKey.selected === "mary-had-a-little-lamb" && songKey.state === "mary-had-a-little-lamb",
      JSON.stringify(songKey));
    check("play: rung picker has right hand, roots and full", opts.rungs.join(",") === "rh,roots,full", opts.rungs.join(","));
    check("play: Keyboard panes hidden in Play", opts.lowerHidden);

    function playAreaBox() {
      return p.evaluate(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height) };
        };
        const sheet = document.getElementById("play-sheet");
        const pause = document.getElementById("play-pause");
        const wait = document.getElementById("play-wait");
        const label = wait && wait.parentElement ? wait.parentElement.textContent.replace(/\s+/g, " ").trim() : "";
        return {
          wrap: box(document.querySelector(".kb-wrap")),
          highway: box(document.getElementById("highway")),
          keys: box(document.getElementById("kb-scroll")),
          sheetOpen: !!(sheet && !sheet.hidden),
          sheetRole: sheet ? sheet.getAttribute("role") : null,
          modal: sheet ? sheet.getAttribute("aria-modal") : null,
          start: (document.getElementById("play-toggle") || {}).textContent || "",
          restart: (document.getElementById("play-restart") || {}).textContent || "",
          restartShown: (function () { const b = document.getElementById("play-restart");
            return !!b && !b.hidden && getComputedStyle(b).display !== "none" && !b.disabled; })(),
          pauseShown: !!(pause && !pause.hidden),
          pauseLabel: pause ? pause.getAttribute("aria-label") : null,
          waitLabel: label,
          playing: window.__pfTest.play.state().playing,
          statusVisible: (function () {
            const wrap = document.querySelector(".status-wrap");
            const r = wrap.getBoundingClientRect();
            return r.height > 0 && getComputedStyle(wrap).display !== "none";
          })(),
          midiShown: (function () {
            const el = document.getElementById("play-midi");
            const r = el && el.getBoundingClientRect();
            return !!(el && r.height > 0 && getComputedStyle(el).display !== "none");
          })(),
          midiText: (document.getElementById("play-midi-msg") || {}).innerText
            ? document.getElementById("play-midi-msg").innerText.replace(/\s+/g, " ").trim() : "",
          midiConnectShown: (function () {
            const btn = document.getElementById("play-midi-connect");
            return !!(btn && !btn.hidden && btn.getBoundingClientRect().height > 0);
          })(),
          midiConnectLabel: (document.getElementById("play-midi-connect") || {}).getAttribute
            ? document.getElementById("play-midi-connect").getAttribute("aria-label") : null,
          needsConnect: document.getElementById("status").classList.contains("is-connect"),
          headerVisible: (function () {
            const top = document.querySelector(".top");
            const r = top.getBoundingClientRect();
            return r.height > 0 && getComputedStyle(top).display !== "none";
          })(),
          headerTop: Math.round(document.querySelector(".top").getBoundingClientRect().top),
          soundInSheet: (function () {
            const sheet = document.getElementById("play-sheet");
            const sound = document.getElementById("sound-controls");
            const btn = document.getElementById("btn-sound");
            const vol = document.getElementById("sound-volume");
            return !!(sheet && sound && sheet.contains(sound)
              && /Sound /.test((btn && btn.getAttribute("aria-label")) || "")
              && /Volume/.test((vol && vol.getAttribute("aria-label")) || ""));
          })(),
          testSwitch: (function () {
            const menu = document.getElementById("play-menu");
            const items = menu ? [...menu.querySelectorAll("button")].map((b) => b.textContent.trim()) : [];
            return items.join(",") === "Songs,Jam,Arcade,Display,Sounds,Connection"
              && !document.getElementById("play-to-test") && !document.getElementById("play-sheet-tabs");
          })(),
          menuOpen: (function () {
            const menu = document.getElementById("play-menu");
            return !!(menu && !menu.hidden && menu.getBoundingClientRect().height > 0);
          })(),
          keysAriaHidden: document.getElementById("kb-scroll").getAttribute("aria-hidden"),
          menuInHighway: (function () {
            if (!sheet || sheet.hidden) return false;
            const sr = sheet.getBoundingClientRect();
            const slot = document.querySelector(".highway-slot");
            const slotR = slot.getBoundingClientRect();
            const keysR = document.getElementById("kb-scroll").getBoundingClientRect();
            return Math.abs(sr.top - slotR.top) <= 2
              && Math.abs(sr.left - slotR.left) <= 2
              && Math.abs(sr.bottom - slotR.bottom) <= 2
              && sr.bottom <= keysR.top + 2
              && keysR.height > 0;
          })(),
          keysBottom: Math.round(document.getElementById("kb-scroll").getBoundingClientRect().bottom),
          scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
          scrollHeight: Math.max(
            document.documentElement.scrollHeight,
            document.body.scrollHeight,
            (document.scrollingElement || document.documentElement).scrollHeight
          ),
          innerHeight: window.innerHeight,
          padTop: parseFloat(getComputedStyle(document.body).paddingTop) || 0,
          padBottom: parseFloat(getComputedStyle(document.body).paddingBottom) || 0
        };
      });
    }
    function keyboardAnchored(a, b) {
      return a.keysBottom === b.keysBottom && a.keys.h === b.keys.h && a.wrap.bottom === b.wrap.bottom;
    }
    function samePlayArea(a, b) {
      return JSON.stringify(a.wrap) === JSON.stringify(b.wrap)
        && JSON.stringify(a.highway) === JSON.stringify(b.highway)
        && JSON.stringify(a.keys) === JSON.stringify(b.keys);
    }
    async function waitingNoteGeometry() {
      return p.evaluate(() => {
        const cv = document.getElementById("highway");
        const keys = document.getElementById("kb-scroll").getBoundingClientRect();
        const hr = cv.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        const backingOk = cv.width === Math.round(hr.width * dpr) && cv.height === Math.round(hr.height * dpr);
        const ctx = cv.getContext("2d");
        const img = ctx.getImageData(0, 0, cv.width, cv.height);
        const data = img.data;
        // Note bars are amber; the lane board and lines are faint neutrals.
        const amber = (i) => data[i + 3] > 150 && data[i] > 170 && data[i + 1] > 110 && data[i + 2] < 125;
        let maxY = -1;
        for (let y = cv.height - 1; y >= 0; y--) {
          const row = y * cv.width * 4;
          for (let x = 0; x < cv.width; x++) {
            if (amber(row + x * 4)) { maxY = y; break; }
          }
          if (maxY >= 0) break;
        }
        const noteBottom = maxY < 0 ? null : hr.top + (maxY + 1) / dpr;
        const st = window.__pfTest.play.state();
        return {
          backingOk,
          canvasW: cv.width,
          canvasH: cv.height,
          cssW: Math.round(hr.width),
          cssH: Math.round(hr.height),
          dpr,
          noteBottom: noteBottom == null ? null : Math.round(noteBottom * 10) / 10,
          keysTop: Math.round(keys.top * 10) / 10,
          canvasBottom: Math.round(hr.bottom * 10) / 10,
          gap: noteBottom == null ? null : Math.round((keys.top - noteBottom) * 10) / 10,
          slotGap: Math.round((keys.top - hr.bottom) * 10) / 10,
          playing: st.playing,
          beat: st.beat,
          step: st.step,
          wait: st.wait
        };
      });
    }
    function hitLineAtKeys(g) {
      return g && g.backingOk === true && g.wait === true && g.playing === true
        && g.noteBottom != null && Math.abs(g.gap) <= 6 && Math.abs(g.slotGap) <= 2;
    }
    await p.evaluate(() => window.__pfTest.play.showMenu());
    const overlayOpen = await playAreaBox();
    check("play: menu is shown in the highway area on entering Play",
      overlayOpen.sheetOpen === true && overlayOpen.sheetRole === "region" && overlayOpen.modal !== "true"
        && overlayOpen.start === "Play" && overlayOpen.pauseShown === false && overlayOpen.playing === false
        && overlayOpen.headerVisible === false
        && overlayOpen.menuInHighway === true && overlayOpen.keysAriaHidden !== "true"
        && overlayOpen.menuOpen === true,
      JSON.stringify(overlayOpen));
    check("play: sheet has Music, Display, Sound, Keys, and Test tabs, and the header is hidden",
      overlayOpen.soundInSheet === true && overlayOpen.testSwitch === true && overlayOpen.headerVisible === false,
      JSON.stringify({ soundInSheet: overlayOpen.soundInSheet, testSwitch: overlayOpen.testSwitch, headerVisible: overlayOpen.headerVisible }));
    const showPlaySheetTab = (id) => p.evaluate((id) => window.__pfTest.play.sheetTab(id), id);
    const sheetTabInfo = () => p.evaluate(() => {
      const vis = (el) => !!(el && !el.hidden && el.getBoundingClientRect().height > 0 && getComputedStyle(el).display !== "none");
      const menu = document.getElementById("play-menu");
      const title = document.getElementById("play-panel-title");
      return {
        listRole: menu ? menu.tagName.toLowerCase() : null,
        listLabel: menu ? menu.getAttribute("aria-label") : null,
        tabs: menu ? [...menu.querySelectorAll("button")].map((b) => ({
          label: b.textContent.trim(), id: b.id, panel: b.getAttribute("data-play-panel")
        })) : [],
        selected: window.__pfTest.play.state().sheetTab,
        saved: localStorage.getItem("aplus.playsheet.tab.v2"),
        menu: vis(menu),
        back: vis(document.getElementById("play-menu-back")),
        title: title && !title.hidden ? title.textContent.trim() : "",
        panels: {
          music: vis(document.getElementById("play-panel-music")),
          display: vis(document.getElementById("play-panel-display")),
          sound: vis(document.getElementById("play-panel-sound")),
          arcade: vis(document.getElementById("play-panel-arcade")),
          test: vis(document.getElementById("play-panel-test"))
        },
        song: vis(document.getElementById("play-song")),
        challenge: vis(document.getElementById("play-challenge")),
        tempo: vis(document.getElementById("play-tempo")),
        keys: vis(document.getElementById("play-keys")),
        colors: vis(document.getElementById("play-colors")),
        soundBtn: vis(document.getElementById("btn-sound")),
        soundVol: vis(document.getElementById("sound-volume")),
        stats: vis(document.getElementById("panel-stats")),
        midi: vis(document.getElementById("play-midi")),
        play: vis(document.getElementById("play-toggle")),
        testSwitch: !document.getElementById("play-to-test"),
        labelled: document.getElementById("play-sheet").getAttribute("aria-label") === "A+Piano" || document.getElementById("play-sheet").getAttribute("aria-labelledby")
      };
    });
    const tab0 = await sheetTabInfo();
    check("play: opening the menu shows the main list, with no panel open",
      tab0.listRole === "nav" && tab0.listLabel === "Play menu"
        && tab0.tabs.map((t) => t.label).join(",") === "Songs,Jam,Arcade,Display,Sounds,Connection"
        && tab0.tabs.map((t) => t.panel).join(",") === "songs,beats,arcade,display,sound,test"
        && tab0.selected === "menu" && tab0.saved === null && tab0.menu === true && tab0.back === false
        && tab0.panels.music === false && tab0.panels.display === false && tab0.panels.sound === false && tab0.panels.arcade === false && tab0.panels.test === false
        && tab0.song === false && tab0.play === false && tab0.testSwitch === true && tab0.labelled,
      JSON.stringify(tab0));
    await p.click("#play-menu-display");
    await new Promise((r) => setTimeout(r, 180)); // let the 140ms press semi-fill fade finish before reading colors
    const tabD = await sheetTabInfo();
    check("play: Display opens only the Display section, with Back",
      tabD.selected === "display" && tabD.saved === null && tabD.menu === false && tabD.back === true && tabD.title === "Display"
        && tabD.panels.music === false && tabD.panels.display === true && tabD.panels.sound === false && tabD.panels.arcade === false && tabD.panels.test === false
        && tabD.song === false && tabD.colors === true && tabD.keys === false && tabD.soundBtn === false && tabD.midi === false && tabD.play === false,
      JSON.stringify(tabD));
    const colorMap = await p.evaluate(async () => {
      const C = window.__pfTest.color;
      const raf = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const root = document.documentElement;
      const cs = (k) => getComputedStyle(root).getPropertyValue(k).trim();
      function hexToRgb(h) {
        const m = /^#([0-9a-f]{6})$/i.exec(String(h || "").trim());
        if (!m) {
          const m2 = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(String(h || ""));
          return m2 ? [+m2[1], +m2[2], +m2[3]] : null;
        }
        const n = parseInt(m[1], 16);
        return [n >> 16, (n >> 8) & 255, n & 255];
      }
      function lum(rgb) {
        const f = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
      }
      function contrast(a, b) {
        const A = hexToRgb(a), B = hexToRgb(b);
        if (!A || !B) return 0;
        const L1 = lum(A), L2 = lum(B);
        return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      }
      const saved = () => { try { return JSON.parse(localStorage.getItem("aplus.color.v1") || "null"); } catch (e) { return "corrupt"; } };
      const field = document.getElementById("play-colors");
      const order = Array.from(field.querySelectorAll(".play-prop-row")).map((row) => ({
        label: row.querySelector("label").textContent.trim(),
        id: row.querySelector("input").id,
        min: row.querySelector("input").min, max: row.querySelector("input").max, step: row.querySelector("input").step,
        value: row.querySelector("input").value,
        out: row.querySelector("output").textContent.trim(),
        clip: row.querySelector("output").scrollWidth > row.querySelector("output").clientWidth + 1
      }));
      const fixedKeys = ["--bg", "--bg-elev", "--surface", "--surface-2", "--text", "--text-dim", "--text-faint", "--key-white", "--key-black", "--bg-glow"];
      const fixedBefore = fixedKeys.map(cs);
      const start = {
        hsb: C.hsb(), accent: cs("--accent"), soft: cs("--accent-soft"), ink: cs("--accent-ink"), glow: cs("--glow"),
        bg: cs("--bg"), meta: document.querySelector('meta[name="theme-color"]').getAttribute("content"),
        data: root.getAttribute("data-color"), oldSlider: !!document.getElementById("play-color")
      };
      const setSlider = async (id, v) => {
        const e = document.getElementById(id);
        e.value = String(v);
        e.dispatchEvent(new Event("input", { bubbles: true }));
        await raf();
      };
      // Move each slider.
      const before = { accent: cs("--accent"), sat: cs("--sat-track"), bri: cs("--bri-track") };
      await setSlider("play-hue", 213);
      const hueMove = { hsb: C.hsb(), accent: cs("--accent"), soft: cs("--accent-soft"), sat: cs("--sat-track"), bri: cs("--bri-track"),
        out: document.getElementById("play-hue-out").textContent.trim(), saved: saved() };
      await setSlider("play-sat", 20);
      const satMove = { hsb: C.hsb(), accent: cs("--accent"), sat: cs("--sat-track"), out: document.getElementById("play-sat-out").textContent.trim(), saved: saved() };
      await setSlider("play-bright", 60);
      const briMove = { hsb: C.hsb(), accent: cs("--accent"), bri: cs("--bri-track"), out: document.getElementById("play-bright-out").textContent.trim(), saved: saved() };
      const fixedAfter = fixedKeys.map(cs);
      // Contrast sweep across hues, saturations, and brightness (incl. deep blue/violet, bright yellow, gray).
      const combos = [];
      for (let h = 0; h < 360; h += 15) for (const s of [0, 30, 60, 100]) for (const b of [45, 60, 75, 88, 100]) combos.push({ h, s, b });
      combos.push({ h: 240, s: 100, b: 45 }, { h: 270, s: 100, b: 45 }, { h: 60, s: 100, b: 100 }, { h: 32, s: 0, b: 88 }, { h: 200, s: 0, b: 45 });
      const bg = start.bg;
      let minAccentBg = 99, minInk = 99, worst = null;
      const inkSeen = new Set();
      const pill = document.querySelector('#play-keys input[value="octaves"]').closest("label");
      const playBtn = document.getElementById("play-toggle");
      // Composite a possibly translucent fill over the opaque color painted behind it.
      const over = (top, under) => {
        const T = hexToRgb(top), U = hexToRgb(under);
        const m = /rgba\([^)]*,\s*([0-9.]+)\)/.exec(String(top || ""));
        const a = m ? +m[1] : 1;
        return T.map((v, i) => Math.round(v * a + U[i] * (1 - a)));
      };
      const rgbStr = (rgb) => "rgb(" + rgb.join(", ") + ")";
      const behind = (el) => {
        for (let n = el.parentElement; n; n = n.parentElement) {
          const b = getComputedStyle(n).backgroundColor;
          if (b && b !== "rgba(0, 0, 0, 0)" && b !== "transparent") return rgbStr(over(b, bg));
        }
        return bg;
      };
      const pillContrast = () => {
        const st = getComputedStyle(pill);
        const fill = rgbStr(over(st.backgroundColor, behind(pill)));
        return contrast(st.color, fill);
      };
      let minPillPlain = 99, minPillTinted = 99, minToggleInk = 99;
      const fillBefore = C.fill();
      for (const c of combos) {
        C.set(c, true);
        const accent = cs("--accent"), ink = cs("--accent-ink");
        inkSeen.add(ink);
        const a = contrast(accent, bg), i = contrast(ink, accent);
        if (a < minAccentBg) { minAccentBg = a; worst = { c, accent, kind: "accent/bg" }; }
        if (i < minInk) { minInk = i; if (i < 4.5) worst = { c, accent, ink, kind: "ink" }; }
        // Active outlined pill text on Plain and Tinted fills; Play keeps --accent-ink on solid accent.
        C.setFill("plain", false);
        minPillPlain = Math.min(minPillPlain, pillContrast());
        C.setFill("tinted", false);
        minPillTinted = Math.min(minPillTinted, pillContrast());
        minToggleInk = Math.min(minToggleInk, contrast(getComputedStyle(playBtn).color, rgbStr(over(getComputedStyle(playBtn).backgroundColor, behind(playBtn)))));
      }
      C.setFill(fillBefore, false);
      // Pill text as actually rendered for a deep blue and for default amber.
      C.set({ h: 240, s: 100, b: 45 }, true);
      const deepBlue = { accent: cs("--accent"), ink: getComputedStyle(pill).color, pillBg: getComputedStyle(pill).backgroundColor };
      C.set({ h: 32, s: 60, b: 88 }, true);
      const amberPill = { accent: cs("--accent"), ink: getComputedStyle(pill).color };
      C.set(C.defaults(), true);
      const pillSweep = { minPillPlain: Math.round(minPillPlain * 100) / 100, minPillTinted: Math.round(minPillTinted * 100) / 100, minToggleInk: Math.round(minToggleInk * 100) / 100 };
      return {
        order, start, before, hueMove, satMove, briMove,
        fixedSame: fixedBefore.join("|") === fixedAfter.join("|"), fixedBefore,
        defaults: C.defaults(),
        sweep: { n: combos.length, minAccentBg: Math.round(minAccentBg * 100) / 100, minInk: Math.round(minInk * 100) / 100, worst, inks: Array.from(inkSeen) },
        deepBlue, amberPill,
        restored: { hsb: C.hsb(), accent: cs("--accent") },
        pillSweep
      };
    });
    const O = colorMap.order;
    check("play: Colors shows Hue, Saturation, Brightness sliders in that order at default Amber 32° / 60% / 88%",
      O.length === 3 && O.map((o) => o.label).join(",") === "Hue,Saturation,Brightness"
        && O.map((o) => o.id).join(",") === "play-hue,play-sat,play-bright"
        && O[0].min === "0" && O[0].max === "360" && O[0].step === "1" && O[0].value === "32" && O[0].out === "32°"
        && O[1].min === "0" && O[1].max === "100" && O[1].step === "1" && O[1].value === "60" && O[1].out === "60%"
        && O[2].min === "45" && O[2].max === "100" && O[2].step === "1" && O[2].value === "88" && O[2].out === "88%"
        && O.every((o) => !o.clip) && !colorMap.start.oldSlider
        && colorMap.start.accent.toLowerCase() === "#e0a15a" && colorMap.start.soft === "rgba(224, 161, 90, 0.18)"
        && colorMap.start.ink === "#1a120a" && colorMap.start.glow === "#ffb45a"
        && colorMap.start.bg === "#14110e" && colorMap.start.meta === "#14110e" && colorMap.start.data === "amber"
        && colorMap.defaults.h === 32 && colorMap.defaults.s === 60 && colorMap.defaults.b === 88,
      JSON.stringify({ order: O, start: colorMap.start }));
    const H = colorMap.hueMove, S = colorMap.satMove, B = colorMap.briMove, B4 = colorMap.before;
    check("play: moving Hue, Saturation, Brightness updates --accent, --accent-soft, track previews, readouts, and saves {h, s, b}",
      H.hsb.h === 213 && H.hsb.s === 60 && H.hsb.b === 88 && H.accent !== B4.accent && H.out === "213°"
        && H.sat !== B4.sat && H.bri !== B4.bri && /^rgba\(\d+, \d+, \d+, 0\.18\)$/.test(H.soft)
        && H.saved && H.saved.h === 213 && H.saved.s === 60 && H.saved.b === 88
        && S.hsb.s === 20 && S.accent !== H.accent && S.out === "20%" && S.saved.s === 20
        && B.hsb.b === 60 && B.accent !== S.accent && B.out === "60%" && B.saved.b === 60 && B.bri !== S.bri
        && colorMap.fixedSame,
      JSON.stringify({ H, S, B, fixedSame: colorMap.fixedSame }));
    check("play: accent stays readable across Hue/Saturation/Brightness; active outlined pill text readable on Plain and Tinted fills; Play keeps readable --accent-ink (deep blue/violet, bright yellow, gray)",
      colorMap.sweep.minAccentBg >= 3 && colorMap.sweep.minInk >= 4.5
        && colorMap.pillSweep.minPillPlain >= 4.5 && colorMap.pillSweep.minPillTinted >= 4.5 && colorMap.pillSweep.minToggleInk >= 4.5
        && colorMap.deepBlue.accent !== "" && colorMap.amberPill.accent.toLowerCase() === "#e0a15a"
        && colorMap.restored.accent.toLowerCase() === "#e0a15a",
      JSON.stringify({ sweep: colorMap.sweep, pillSweep: colorMap.pillSweep, deepBlue: colorMap.deepBlue, amberPill: colorMap.amberPill }));

    // Migration of old saved Color presets and corrupt/missing fallback (fresh loads).
    const mig = {};
    for (const [name, raw] of [["blue", JSON.stringify({ id: "blue" })], ["amber", JSON.stringify({ id: "amber" })], ["violetStr", JSON.stringify("violet")], ["hueIdx", JSON.stringify({ hue: 8 })], ["hsb", JSON.stringify({ h: 120, s: 40, b: 70 })], ["lowB", JSON.stringify({ h: 10, s: 50, b: 5 })], ["corrupt", "{not json"], ["unknown", JSON.stringify({ id: "nope" })], ["missing", null]]) {
      const q = await browser.newPage();
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await q.evaluateOnNewDocument((raw) => {
        try {
          localStorage.removeItem("aplus.color.v1");
          if (raw !== null) localStorage.setItem("aplus.color.v1", raw);
        } catch (e) {}
      }, raw);
      await q.goto(URL, { waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.color, { timeout: 8000 });
      mig[name] = await q.evaluate(() => ({
        hsb: window.__pfTest.color.hsb(),
        accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
        bg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
        outs: ["play-hue-out", "play-sat-out", "play-bright-out"].map((id) => document.getElementById(id).textContent.trim()).join(" ")
      }));
      await q.close();
    }
    const isAmber = (m) => m.hsb.h === 32 && m.hsb.s === 60 && m.hsb.b === 88 && m.accent.toLowerCase() === "#e0a15a";
    check("play: old saved Color presets migrate to their Hue/Saturation/Brightness; corrupt or missing falls back to Amber",
      mig.blue.hsb.h === 213 && mig.blue.hsb.s === 50 && mig.blue.hsb.b === 97 && mig.blue.bg === "#14110e"
        && isAmber(mig.amber) && mig.violetStr.hsb.h === 281 && mig.hueIdx.hsb.h === 213
        && mig.hsb.hsb.h === 120 && mig.hsb.hsb.s === 40 && mig.hsb.hsb.b === 70 && mig.hsb.outs === "120° 40% 70%"
        && mig.lowB.hsb.b === 45
        && isAmber(mig.corrupt) && isAmber(mig.unknown) && isAmber(mig.missing),
      JSON.stringify(mig));

    // Plain | Tinted: pill toggles use a colored outline when active; Plain (default) keeps inactive pills flat dark --bg-elev, Tinted gives inactive pills a clear 20% accent tint.
    const pillInfo = () => p.evaluate(() => {
      const root = document.documentElement;
      const probe = document.createElement("span");
      document.body.appendChild(probe);
      const tok = (v) => { probe.style.backgroundColor = ""; probe.style.backgroundColor = v; const c = getComputedStyle(probe).backgroundColor; return c; };
      const accent = tok("var(--accent)"), elev = tok("var(--bg-elev)"), soft = tok("var(--accent-soft)"), surf2 = tok("var(--surface-2)"), wash = tok("color-mix(in srgb, var(--accent) 20%, var(--bg-elev))"), text = (() => { probe.style.color = "var(--text)"; return getComputedStyle(probe).color; })();
      probe.remove();
      const info = (el) => {
        const st = getComputedStyle(el);
        return { bg: st.backgroundColor, color: st.color, border: st.borderTopColor + " " + st.borderTopWidth, shadow: st.boxShadow, w: Math.round(el.getBoundingClientRect().width * 10) / 10 };
      };
      const oct = document.querySelector('#play-keys input[value="octaves"]').closest("label");
      const keys = document.querySelector('#play-keys input[value="keys"]').closest("label");
      const measures = document.querySelector('#play-unit input[value="measures"]').closest("label");
      const plain = document.querySelector('#play-pill-fill input[value="plain"]').closest("label");
      const tinted = document.querySelector('#play-pill-fill input[value="tinted"]').closest("label");
      const toggle = document.getElementById("play-toggle");
      const bar = document.getElementById("play-pill-fill");
      const legend = document.querySelector("#play-colors legend");
      const hueRow = document.getElementById("play-hue").closest(".play-prop-row");
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem("aplus.color.v1") || "null"); } catch (e) { saved = "corrupt"; }
      return {
        accent, elev, soft, surf2, wash, text,
        attr: root.getAttribute("data-pill-fill"),
        fill: window.__pfTest.color.fill(),
        checked: (document.querySelector('#play-pill-fill input:checked') || {}).value,
        labels: [...bar.querySelectorAll("label")].map((l) => l.textContent.trim()).join("|"),
        underLegend: legend.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING ? bar.compareDocumentPosition(hueRow) & Node.DOCUMENT_POSITION_FOLLOWING ? true : false : false,
        barRight: Math.round(bar.getBoundingClientRect().right), panelRight: Math.round(document.getElementById("play-panel-display").getBoundingClientRect().right),
        overflow: document.getElementById("play-panel-display").scrollWidth > document.getElementById("play-panel-display").clientWidth + 1,
        oct: info(oct), keys: info(keys), measures: info(measures), plain: info(plain), tinted: info(tinted),
        toggle: { bg: getComputedStyle(toggle).backgroundColor, color: getComputedStyle(toggle).color },
        saved
      };
    });
    await p.evaluate(() => { window.__pfTest.play.setSheet(true); window.__pfTest.play.sheetTab("display"); });
    const outlined = (x, t) => x.border.startsWith(t.accent) && x.shadow.includes(t.accent) && x.color === t.text;
    await new Promise((r) => setTimeout(r, 250)); // let color transitions from the sweep above settle before reading pill colors
    const P0 = await pillInfo();
    check("play: default Plain — active pill toggles have a colored outline, dark --bg-elev fill, and bright text; Plain | Tinted sits under Colors before Hue; Play stays solid",
      P0.attr === "plain" && P0.fill === "plain" && P0.checked === "plain" && P0.labels === "Plain|Tinted" && P0.underLegend
        && outlined(P0.oct, P0) && P0.oct.bg === P0.elev
        && outlined(P0.measures, P0) && P0.measures.bg === P0.elev
        && outlined(P0.plain, P0) && P0.plain.bg === P0.elev
        && P0.keys.bg !== P0.accent && !P0.keys.shadow.includes(P0.accent)
        && P0.toggle.bg === P0.accent
        && !P0.overflow && P0.barRight <= P0.panelRight,
      JSON.stringify(P0));
    await p.click('#play-pill-fill label:has(input[value="tinted"])');
    await new Promise((r) => setTimeout(r, 180)); // let the 140ms press semi-fill fade finish before reading colors
    const T1 = await pillInfo();
    await p.reload({ waitUntil: "load" });
    await p.waitForFunction(() => window.__pfTest && window.__pfTest.color, { timeout: 8000 });
    const T2 = await pillInfo();
    await p.evaluate(() => { window.__pfTest.play.setSheet(true); window.__pfTest.play.sheetTab("display"); });
    const T3 = await pillInfo();
    check("play: default Plain keeps inactive pill toggles flat dark on --bg-elev",
      P0.keys.bg === P0.elev && P0.tinted.bg === P0.elev,
      JSON.stringify({ keys: P0.keys, tinted: P0.tinted, elev: P0.elev }));
    check("play: Tinted keeps active pill toggles dark --bg-elev inside the colored outline and gives inactive pills the clear 20% accent tint, keeps the Hue/Saturation/Brightness save, and persists across reload",
      T1.attr === "tinted" && T1.fill === "tinted" && T1.checked === "tinted"
        && outlined(T1.tinted, T1) && T1.tinted.bg === T1.elev && T1.oct.bg === T1.elev && T1.measures.bg === T1.elev
        && T1.keys.bg === T1.wash && T1.plain.bg === T1.wash && T1.wash !== T1.elev && T1.wash !== T1.surf2
        && T1.saved && T1.saved.fill === "tinted" && T1.saved.h === 32 && T1.saved.s === 60 && T1.saved.b === 88
        && T1.toggle.bg === T1.accent
        && T2.attr === "tinted" && T2.fill === "tinted"
        && T3.checked === "tinted" && T3.oct.bg === T3.elev && T3.keys.bg === T3.wash && outlined(T3.oct, T3),
      JSON.stringify({ T1, T2, T3 }));
    // View tabs (Tones | Samples, Stats | Log | Help) are underline tabs; setting toggles stay outlined pills.
    const viewTabs = () => p.evaluate(() => {
      const probe = document.createElement("span");
      document.body.appendChild(probe);
      const tok = (v, prop) => { probe.style[prop] = ""; probe.style[prop] = v; return getComputedStyle(probe)[prop]; };
      const accent = tok("var(--accent)", "backgroundColor"), text = tok("var(--text)", "color"), dim = tok("var(--text-dim)", "color");
      probe.remove();
      const bar = (sel, itemSel, activeSel) => {
        const b = document.querySelector(sel), bs = getComputedStyle(b);
        const items = [...b.querySelectorAll(itemSel)].map((el) => {
          const st = getComputedStyle(el), r = el.getBoundingClientRect();
          return { active: el.matches(activeSel), color: st.color, bg: st.backgroundColor, borders: st.borderTopWidth + st.borderLeftWidth + st.borderRightWidth + st.borderBottomWidth, shadow: st.boxShadow, radius: st.borderRadius, h: Math.round(r.height), w: Math.round(r.width), top: Math.round(r.top) };
        });
        return { box: bs.borderTopWidth + bs.borderLeftWidth + bs.borderRightWidth, hairline: bs.borderBottomWidth, bg: bs.backgroundColor, items };
      };
      const pill = (sel) => { const el = document.querySelector(sel); if (!el) return null; const st = getComputedStyle(el); return st.borderTopColor + " " + st.borderTopWidth + " " + st.boxShadow; };
      return {
        accent, text, dim,
        sound: bar("#play-sound-tab-row", "label", "label:has(input:checked)"),
        pane: bar("#pane-switch", '[role="tab"]', '[aria-selected="true"]'),
        oct: pill('#play-keys label:has(input:checked)'),
        wait: pill('#play-wait-row label:has(input:checked)'),
      };
    });
    const showTab = async (name) => { await p.evaluate((n) => { window.__pfTest.play.setSheet(true); window.__pfTest.play.sheetTab(n); }, name); await new Promise((r) => setTimeout(r, 150)); };
    // Folder tabs: hairline on the top and sides, rounded top corners, and an accent underline on the active one.
    // Inactive text is dim in Plain and bright in Tinted.
    const tabsOk = (b, t, fill) => b.box === "0px0px0px" && b.hairline === "1px" && b.bg === "rgba(0, 0, 0, 0)"
      && b.items.filter((i) => i.active).length === 1
      && b.items.every((i) => i.borders === "1px1px1px0px" && i.radius === "8px 8px 0px 0px" && i.h >= 38
        && (i.active ? i.color === t.text && i.shadow === t.accent + " 0px -2px 0px 0px inset"
          : i.color === (fill === "tinted" ? t.text : t.dim) && !i.shadow.includes(t.accent) && i.bg !== b.items.find((x) => x.active).bg));
    const pillOk = (v, t) => !!v && v.includes(t.accent);
    const VT = {};
    for (const fill of ["plain", "tinted"]) {
      await showTab("display");
      await p.click('#play-pill-fill label:has(input[value="' + fill + '"])');
      await new Promise((r) => setTimeout(r, 180)); // let the 140ms press semi-fill fade finish before reading colors
      await showTab("music");
      const music = await viewTabs();
      await showTab("sound");
      const soundA = await viewTabs();
      await p.click('#play-sound-tab-row label:has(input[value="samples"])');
      await new Promise((r) => setTimeout(r, 330)); // let the 140ms press semi-fill fade finish before reading colors
      const soundB = await viewTabs();
      await p.click('#play-sound-tab-row label:has(input[value="tones"])');
      await showTab("test");
      const pane = await viewTabs();
      VT[fill] = { music, soundA, soundB, pane };
    }
    await showTab("display"); // the loop above leaves Tinted on
    const shift = (a, b) => a.items.every((i, k) => i.w === b.items[k].w && i.top === b.items[k].top && i.h === b.items[k].h);
    check("play: Tones | Samples and Stats | Log | Help are folder view tabs (rounded top, hairline top and sides, accent underline on the active tab) in Plain and Tinted, with no layout shift; setting toggles stay outlined pills",
      ["plain", "tinted"].every((f) => {
        const v = VT[f], t = v.music;
        return tabsOk(v.soundA.sound, t, f) && tabsOk(v.soundB.sound, t, f) && tabsOk(v.pane.pane, t, f)
          && shift(v.soundA.sound, v.soundB.sound) && pillOk(v.music.wait, t) && pillOk(v.pane.oct, t);
      }),
      JSON.stringify(VT));
    // Slider moves keep Tinted.
    await p.evaluate(() => { const e = document.getElementById("play-hue"); e.value = "200"; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); });
    const T4 = await pillInfo();
    await p.click("#play-display-reset-all");
    await new Promise((r) => setTimeout(r, 180)); // let the 140ms press semi-fill fade finish before reading colors
    const R1 = await pillInfo();
    check("play: moving Hue keeps Tinted; Reset All restores Plain with default Amber",
      T4.saved && T4.saved.h === 200 && T4.saved.fill === "tinted" && T4.attr === "tinted"
        && R1.attr === "plain" && R1.fill === "plain" && R1.checked === "plain" && R1.oct.bg === R1.elev && R1.keys.bg === R1.elev
        && R1.saved && R1.saved.fill === "plain" && R1.saved.h === 32 && R1.saved.s === 60 && R1.saved.b === 88,
      JSON.stringify({ T4, R1 }));
    // Display view tabs: Theme | Keyboard | Notes, Theme active by default, Reset All below every tab.
    const dispTabs = await p.evaluate(async () => {
      const vis = (el) => !!(el && !el.closest("[hidden]") && el.getBoundingClientRect().height > 0 && getComputedStyle(el).display !== "none");
      const row = document.getElementById("play-display-tab-row");
      const tabs = [...row.querySelectorAll('[role="tab"]')];
      const reset = document.getElementById("play-display-reset-all");
      const snap = () => ({
        selected: tabs.filter((t) => t.getAttribute("aria-selected") === "true").map((t) => t.textContent.trim()).join(","),
        theme: vis(document.getElementById("play-colors")), keyboard: vis(document.getElementById("play-keys")) && vis(document.getElementById("play-dims")),
        notes: vis(document.getElementById("play-highway-section")), reset: vis(reset),
        resetBelow: ["play-display-theme", "play-display-keyboard", "play-display-notes"].every((id) => !!(document.getElementById(id).compareDocumentPosition(reset) & Node.DOCUMENT_POSITION_FOLLOWING)),
        panels: ["theme", "keyboard", "notes"].map((n) => { const t = document.getElementById("play-display-tab-" + n); const pn = document.getElementById(t.getAttribute("aria-controls")); return pn.getAttribute("role") === "tabpanel" && pn.getAttribute("aria-labelledby") === t.id; }).every(Boolean)
      });
      const look = (b) => { const st = getComputedStyle(b); return [st.backgroundColor, st.boxShadow, st.borderTopWidth, st.borderRadius, Math.round(b.getBoundingClientRect().height)].join("|"); };
      const out = { labels: tabs.map((t) => t.textContent.trim()), rowRole: row.getAttribute("role"), rowCls: row.className,
        controls: tabs.map((t) => t.getAttribute("aria-controls")).join(","),
        sections: { theme: [...document.querySelectorAll("#play-display-theme fieldset")].map((f) => f.id).join(","), keyboard: [...document.querySelectorAll("#play-display-keyboard > fieldset")].map((f) => f.id).join(","), notes: [...document.querySelectorAll("#play-display-notes > fieldset")].map((f) => f.id).join(",") },
        divider: getComputedStyle(document.getElementById("play-dims")).borderTopWidth,
        firstBorders: ["play-colors", "play-keys", "play-highway-section"].map((id) => getComputedStyle(document.getElementById(id)).borderTopWidth).join(",") };
      out.theme = snap();
      tabs[1].click(); out.keyboard = snap();
      tabs[2].click(); out.notes = snap();
      out.activeLook = look(tabs[2]);
      tabs[0].click(); out.back = snap();
      return out;
    });
    const dt = dispTabs;
    check("play: Display has Theme | Keyboard | Notes underline view tabs, Theme active by default, each tab shows only its sections, and Reset All stays below every tab",
      dt.labels.join("|") === "Theme|Keyboard|Notes" && dt.rowRole === "tablist" && dt.controls === "play-display-theme,play-display-keyboard,play-display-notes"
        && dt.sections.theme === "play-colors,play-effects" && dt.sections.keyboard === "play-keys,play-dims" && dt.sections.notes === "play-highway-section"
        && dt.theme.selected === "Theme" && dt.theme.theme && !dt.theme.keyboard && !dt.theme.notes && dt.theme.reset
        && dt.keyboard.selected === "Keyboard" && !dt.keyboard.theme && dt.keyboard.keyboard && !dt.keyboard.notes && dt.keyboard.reset
        && dt.notes.selected === "Notes" && !dt.notes.theme && !dt.notes.keyboard && dt.notes.notes && dt.notes.reset
        && dt.back.selected === "Theme" && dt.back.theme
        && [dt.theme, dt.keyboard, dt.notes].every((x) => x.resetBelow && x.panels)
        && dt.divider === "1px" && dt.firstBorders === "0px,0px,0px",
      JSON.stringify(dt));
    await p.click("#play-menu-back");
    await p.click("#play-menu-sound");
    const tabS = await sheetTabInfo();
    check("play: Sound opens only the sound controls",
      tabS.selected === "sound" && tabS.saved === null && tabS.menu === false && tabS.back === true && tabS.title === "Sounds"
        && tabS.panels.test === false && tabS.panels.display === false && tabS.panels.sound === true && tabS.panels.arcade === false
        && tabS.soundBtn === true && tabS.soundVol === true && tabS.keys === false && tabS.song === false
        && tabS.midi === false && tabS.play === false,
      JSON.stringify(tabS));
    const voiceMap = await p.evaluate(() => {
      const S = window.__pfTest.sound;
      const d = S.defaults();
      const group = document.querySelector('#play-voice .play-keys-modes');
      const radios = [...document.querySelectorAll('#play-voice input[name="play-voice"]')];
      const labels = [...document.querySelectorAll("#play-voice .play-keys-modes label")].map((l) => l.textContent.trim());
      const legend = document.querySelector("#play-voice legend");
      const soft = S.voicePreset("soft-piano");
      const ep = S.voicePreset("electric-piano");
      const organ = S.voicePreset("organ");
      const classic = (note, pid) => {
        const P = { "small-speaker": { harmonics: [0.3, 0.18, 0.1], boostEnd: 72 }, "full-range": { harmonics: [0.16, 0, 0], boostEnd: 84 } }[pid];
        const fade = note >= P.boostEnd ? 0 : note <= 48 ? 1 : (() => { const t = (note - 48) / (P.boostEnd - 48); return 1 - t * t * (3 - 2 * t); })();
        const ref = 0.72 * 0.72 + 0.58 * 0.58;
        let power = ref;
        for (let i = 0; i < 3; i++) { const a = (P.harmonics[i] || 0) * fade; power += a * a; }
        return Math.sqrt(ref / Math.max(power, 1e-6));
      };
      const store0 = (() => { try { return JSON.parse(localStorage.getItem("aplus.sound.v1") || "{}"); } catch (e) { return {}; } })();
      const afterEl = document.querySelector('#play-voice input[value="electric-piano"]');
      afterEl.checked = true;
      afterEl.dispatchEvent(new Event("change", { bubbles: true }));
      const mid = { voice: S.voice(), pressed: radios.map((r) => r.getAttribute("aria-pressed")), saved: JSON.parse(localStorage.getItem("aplus.sound.v1") || "{}").voice };
      S.setVoice("nope");
      const fallback = S.voice();
      S.setVoice("organ");
      const organSet = S.voice();
      S.setVoice(d.voice);
      return {
        ids: d.ids, def: d.voice, start: store0.voice || S.voice(),
        legend: legend && legend.textContent.trim(),
        group: group && group.getAttribute("role") + ":" + group.getAttribute("aria-label"),
        labels, values: radios.map((r) => r.value),
        pressed0: radios.map((r) => (r.value === "soft-piano" ? "true" : "false")),
        mid, fallback, organSet, restored: S.voice(),
        softEnv: JSON.stringify(soft.env), epEnv: JSON.stringify(ep.env),
        softOsc: soft.oscs.map((o) => o.type + ":" + o.detune + ":" + o.level).join(","),
        softFilter: soft.filter, epBrighter: ep.filter.base > soft.filter.base && ep.filter.vel > soft.filter.vel,
        organSustain: organ.sustain === true && organ.env.points.length === 0 && organ.release < soft.release,
        mix: [48, 60, 72].every((n) => Math.abs(S.mixNorm(n, "full-range", "soft-piano") - classic(n, "full-range")) < 1e-12)
          && [48, 60, 72].every((n) => Math.abs(S.mixNorm(n, "small-speaker", "soft-piano") - classic(n, "small-speaker")) < 1e-12)
      };
    });
    check("play: Tone choice defaults to Soft Piano, saves, clamps, and keeps today's piano mix",
      voiceMap.def === "soft-piano" && voiceMap.ids.join(",") === "soft-piano,electric-piano,organ"
        && voiceMap.legend === "Tone" && voiceMap.group === "radiogroup:Tone"
        && voiceMap.labels.join(",") === "Soft Piano,Electric Piano,Organ"
        && voiceMap.values.join(",") === "soft-piano,electric-piano,organ"
        && voiceMap.softOsc === "triangle:-7:0.72,triangle:6:0.58"
        && voiceMap.softEnv === JSON.stringify({ attack: 0.008, points: [[0.67, 0.06], [0.3, 1.6], [0, 7.5]] })
        && voiceMap.softFilter.base === 700 && voiceMap.softFilter.vel === 4800 && voiceMap.softFilter.sweep === 0.42
        && voiceMap.epEnv === JSON.stringify({ attack: 0.006, points: [[0.67, 0.06], [0.3, 1.6], [0, 7.5]] })
        && voiceMap.epBrighter
        && voiceMap.organSustain && voiceMap.mix
        && voiceMap.mid.voice === "electric-piano" && voiceMap.mid.saved === "electric-piano"
        && voiceMap.mid.pressed.join(",") === "false,true,false"
        && voiceMap.fallback === "soft-piano" && voiceMap.organSet === "organ" && voiceMap.restored === "soft-piano",
      JSON.stringify(voiceMap));
    const soundTabs = await p.evaluate(async () => {
      const S = window.__pfTest.sound;
      const P = window.__pfTest.play;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const $ = (id) => document.getElementById(id);
      const shown = (id) => { const el = $(id); return !el.hidden && getComputedStyle(el).display !== "none"; };
      const pick = (sel) => { const el = document.querySelector(sel); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); };
      const tab = (v) => pick('#play-sound-tab-row input[value="' + v + '"]');
      const state = () => ({
        tones: document.querySelector('#play-sound-tab-row input[value="tones"]').checked,
        samples: document.querySelector('#play-sound-tab-row input[value="samples"]').checked,
        pressed: [...document.querySelectorAll('#play-sound-tab-row input')].map((r) => r.getAttribute("aria-pressed")).join(","),
        voice: shown("play-voice"), list: shown("play-samples"), rec: shown("play-sample"),
        active: S.voice()
      });
      const row = $("play-sound-tab-row"), panel = $("play-panel-sound");
      const layout = {
        first: row === panel.firstElementChild && row.nextElementSibling === $("play-voice"), volumeLast: panel.lastElementChild.id === "sound-controls",
        cls: row.className, role: row.getAttribute("role") + ":" + row.getAttribute("aria-label"),
        labels: [...row.querySelectorAll("label")].map((l) => l.textContent.trim()).join(","),
        values: [...row.querySelectorAll("input")].map((r) => r.value).join(","),
        fieldsetFlexHidden: getComputedStyle($("play-samples")).display === "none" && true, legendsHidden: ["#play-voice > legend", "#play-samples > legend"].every((q) => document.querySelector(q).getBoundingClientRect().width <= 1)
      };
      await S.sample.clear();
      S.setVoice("soft-piano");
      P.sheetTab("menu"); P.sheetTab("sound");
      const open = state();
      tab("samples");
      const toSamples = state();
      tab("tones");
      const backTones = state();
      // Record a short draft so a sample is active, then reopen Sound.
      tab("samples");
      const sr = 16000, n = Math.round(sr * 0.5), buf = new Float32Array(n);
      for (let i = 0; i < n; i++) buf[i] = 0.4 * Math.sin(2 * Math.PI * 440 * i / sr);
      await S.sample.loadPcm([buf], sr);
      await wait(30);
      const draft = state();
      P.sheetTab("menu"); P.sheetTab("sound");
      const reopenSample = state();
      await S.sample.clear();
      S.setVoice("soft-piano");
      P.sheetTab("menu"); P.sheetTab("sound");
      const reopenTone = state();
      return { layout, open, toSamples, backTones, draft, reopenSample, reopenTone };
    });
    const stOn = (x, samples) => x.samples === samples && x.tones === !samples && x.pressed === (samples ? "false,true" : "true,false")
      && x.voice === !samples && x.list === samples && x.rec === samples;
    const SL = soundTabs.layout;
    check("play: Sound has a Tones | Samples selector at the top and the volume bar at the bottom, styled as view tabs, opening on Tones for a built-in tone",
      SL.first && SL.volumeLast && /\bview-tabs\b/.test(SL.cls) && SL.role === "radiogroup:Tones or Samples"
        && SL.labels === "Tones,Samples" && SL.values === "tones,samples" && SL.fieldsetFlexHidden && SL.legendsHidden
        && stOn(soundTabs.open, false) && soundTabs.open.active === "soft-piano",
      JSON.stringify(soundTabs));
    check("play: switching Tones | Samples only changes the view and keeps the active tone",
      stOn(soundTabs.toSamples, true) && soundTabs.toSamples.active === "soft-piano"
        && stOn(soundTabs.backTones, false) && soundTabs.backTones.active === "soft-piano",
      JSON.stringify({ toSamples: soundTabs.toSamples, backTones: soundTabs.backTones }));
    check("play: reopening Sound opens on Samples while a sample is active, and on Tones after a built-in tone returns",
      soundTabs.draft.active === "sample" && stOn(soundTabs.reopenSample, true) && soundTabs.reopenSample.active === "sample"
        && stOn(soundTabs.reopenTone, false) && soundTabs.reopenTone.active === "soft-piano",
      JSON.stringify({ draft: soundTabs.draft, reopenSample: soundTabs.reopenSample, reopenTone: soundTabs.reopenTone }));
    const sampleCheck = await p.evaluate(async () => {
      // The Tone section itself scrolls; read it while the Tones tab is showing.
      const toneOverflow = getComputedStyle(document.getElementById("play-voice")).overflowY;
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }
      const S = window.__pfTest.sound;
      const list = document.querySelector("#play-voice .play-voice-list");
      const listCS = getComputedStyle(list);
      const recBtn = document.getElementById("play-sample-record");
      const clearBtn = document.getElementById("play-sample-clear");
      const statusEl = document.getElementById("play-sample-status");
      const recCS = getComputedStyle(recBtn);
      // Unit tests: trimBounds
      const sr = 1000;
      const sig = new Float32Array(200);
      for (let i = 50; i < 100; i++) sig[i] = 0.5;
      const b1 = S.sample.trimBounds(sig, sr, { threshold: 0.02, preRollMs: 10, postRollMs: 20 });
      const silent = new Float32Array(100);
      const bZero = S.sample.trimBounds(silent, sr);
      const quiet = new Float32Array(100);
      for (let i = 40; i < 60; i++) quiet[i] = 0.005;
      const bQuiet = S.sample.trimBounds(quiet, sr, { threshold: 0.02, preRollMs: 5, postRollMs: 5 });
      // Smarter autotrim: room noise and a button-tap click before the note must not hold the start at 0
      const asr = 44100;
      let aseed = 12345;
      const arnd = () => { aseed = (aseed * 1103515245 + 12345) & 0x7fffffff; return aseed / 0x7fffffff * 2 - 1; };
      const amk = (durMs) => new Float32Array(Math.round(durMs * asr / 1000));
      const anoise = (b, from, to, amp) => { for (let i = Math.round(from * asr / 1000); i < Math.min(b.length, Math.round(to * asr / 1000)); i++) b[i] += amp * arnd(); };
      const anote = (b, from, amp) => { for (let i = Math.round(from * asr / 1000); i < b.length; i++) { const t = (i - Math.round(from * asr / 1000)) / asr; b[i] += amp * Math.exp(-t * 1.5) * Math.sin(2 * Math.PI * 261.63 * t); } };
      const ams = (x) => Math.round(x / asr * 100000) / 100;
      const roomBuf = amk(1000); anoise(roomBuf, 0, 250, 0.035); anote(roomBuf, 250, 0.6); anoise(roomBuf, 0, 1000, 0.01);
      const clickBuf = amk(1000); anoise(clickBuf, 0, 1000, 0.02); anoise(clickBuf, 5, 7, 0.25); anote(clickBuf, 207, 0.6);
      const constBuf = amk(500); for (let i = 0; i < constBuf.length; i++) constBuf[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / asr);
      const bRoom = S.sample.trimBounds(roomBuf, asr);
      const bClick = S.sample.trimBounds(clickBuf, asr);
      const bConst = S.sample.trimBounds(constBuf, asr);
      const autotrim = { roomStartMs: ams(bRoom.start), clickStartMs: ams(bClick.start), constStart: bConst.start };
      // Unit tests: playbackRate
      const r60 = S.sample.playbackRate(60);
      const r72 = S.sample.playbackRate(72);
      const r48 = S.sample.playbackRate(48);
      const r69 = S.sample.playbackRate(69);
      // Test first-time mic permission interruption edge case
      let trackStopped = false;
      let resolveGum;
      const origMD = navigator.mediaDevices;
      const fakeMD = {
        getUserMedia: () => new Promise((res) => { resolveGum = res; })
      };
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: fakeMD });
      recBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 91 }));
      recBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 91 }));
      resolveGum({ getTracks: () => [{ stop: () => { trackStopped = true; } }] });
      await new Promise((r) => setTimeout(r, 20));
      const permStatus = statusEl.textContent.trim();
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMD });
      // Test loadPcm -> unsaved draft is active, shows Save + Clear -> then Clear discards it
      const tone = new Float32Array(4410); // 0.1s at 44100
      for (let i = 0; i < tone.length; i++) tone[i] = 0.4 * Math.sin(2 * Math.PI * 261.63 * i / 44100);
      await S.sample.loadPcm([tone], 44100, true, true);
      const afterLoad = {
        voice: S.voice(),
        state: S.sample.state(),
        clearHidden: clearBtn.hidden,
        status: statusEl.textContent.trim()
      };
      await S.sample.clear();
      const afterClear = {
        state: S.sample.state(),
        clearHidden: clearBtn.hidden,
        status: statusEl.textContent.trim()
      };
      S.setVoice("soft-piano");
      return {
        dir: listCS.flexDirection,
        overflowY: toneOverflow,
        touchAction: recCS.touchAction,
        b1, bZero, bQuiet, autotrim,
        r60, r72, r48, r69,
        trackStopped, permStatus,
        afterLoad, afterClear
      };
    });
    check("play: Tone list is vertical and scrollable, and sample trim/pitch/permission/draft work",
      sampleCheck.dir === "column" && (sampleCheck.overflowY === "auto" || sampleCheck.overflowY === "scroll")
        && sampleCheck.touchAction === "none"
        && sampleCheck.b1.start === 40 && sampleCheck.b1.end === 120
        && sampleCheck.bZero.start === 0 && sampleCheck.bZero.end === 0
        && sampleCheck.bQuiet.start === 35 && sampleCheck.bQuiet.end === 65
        && Math.abs(sampleCheck.autotrim.roomStartMs - 250) <= 5
        && Math.abs(sampleCheck.autotrim.clickStartMs - 207) <= 5
        && sampleCheck.autotrim.constStart === 0
        && Math.abs(sampleCheck.r60 - 1) < 1e-9
        && Math.abs(sampleCheck.r72 - 2) < 1e-9
        && Math.abs(sampleCheck.r48 - 0.5) < 1e-9
        && Math.abs(sampleCheck.r69 - Math.pow(2, 9 / 12)) < 1e-9
        && sampleCheck.trackStopped === true
        && sampleCheck.permStatus === "Mic ready — hold Record to sample"
        && sampleCheck.afterLoad.voice === "sample"
        && sampleCheck.afterLoad.state.hasSample === true
        && sampleCheck.afterLoad.clearHidden === false
        && sampleCheck.afterLoad.status === "Recorded (0.1s) — tap Save to keep"
        && sampleCheck.afterClear.state.hasSample === false
        && sampleCheck.afterClear.clearHidden === true
        && sampleCheck.afterClear.status === "No saved samples yet",
      JSON.stringify(sampleCheck));
    const emptySample = await p.evaluate(async () => {
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }
      const S = window.__pfTest.sound;
      const pick = (v) => {
        const el = document.querySelector('#play-voice input[value="' + v + '"]');
        el.checked = true;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      S.setVoice("organ");
      const afterPick = { voice: S.voice(),
        checked: [...document.querySelectorAll('#play-voice input')].filter((r) => r.checked).map((r) => r.value) };
      const tone = new Float32Array(4410);
      for (let i = 0; i < tone.length; i++) tone[i] = 0.4 * Math.sin(2 * Math.PI * 261.63 * i / 44100);
      await S.sample.loadPcm([tone], 44100, false, true);
      const afterLoad = S.voice();
      await S.sample.clear();
      const afterClear = { voice: S.voice(), status: document.getElementById("play-sample-status").textContent.trim() };
      S.setVoice("soft-piano");
      return { afterPick, afterLoad, afterClear };
    });
    check("play: Clear discards an unsaved recording and returns to the previous tone",
      emptySample.afterPick.voice === "organ" && emptySample.afterPick.checked.join(",") === "organ"
        && emptySample.afterLoad === "sample"
        && emptySample.afterClear.voice === "organ",
      JSON.stringify(emptySample));
    const androidMic = await p.evaluate(async () => {
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }
      const recBtn = document.getElementById("play-sample-record");
      let asked = 0, gum = 0;
      const origMD = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { gum++; return Promise.reject(Object.assign(new Error("no"), { name: "NotAllowedError" })); } } });
      window.AplusNative = { micPermission: () => "prompt", requestMicPermission: () => { asked++; } };
      recBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 93 }));
      recBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 93 }));
      await new Promise((r) => setTimeout(r, 20));
      const before = { asked, gum, status: document.getElementById("play-sample-status").textContent.trim() };
      window.aplusMicPermission(true);
      const ready = document.getElementById("play-sample-status").textContent.trim();
      window.AplusNative.micPermission = () => "granted";
      recBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 94 }));
      await new Promise((r) => setTimeout(r, 20));
      recBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 94 }));
      const after = { asked, gum, status: document.getElementById("play-sample-status").textContent.trim() };
      delete window.AplusNative;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMD });
      return { before, ready, after };
    });
    check("play: Android asks for mic permission before getUserMedia, then records once granted",
      androidMic.before.asked === 1 && androidMic.before.gum === 0
        && androidMic.before.status === "Allow microphone access, then hold Record to sample."
        && androidMic.ready === "Mic ready — hold Record to sample"
        && androidMic.after.asked === 1 && androidMic.after.gum === 1
        && androidMic.after.status === "Microphone permission denied.",
      JSON.stringify(androidMic));
    const nativeSample = await p.evaluate(async () => {
      const S = window.__pfTest.sound;
      await S.sample.clear();
      S.setVoice("soft-piano");
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }
      const recBtn = document.getElementById("play-sample-record");
      // base64 of little-endian int16: 0, 16384, -16384, -32768, 32767
      const pcm = [0, 0, 0x00, 0x40, 0x00, 0xC0, 0x00, 0x80, 0xFF, 0x7F];
      const b64 = btoa(String.fromCharCode(...pcm));
      const decoded = S.sample.decodePcm16(b64);
      const calls = [];
      let gum = 0;
      const origMD = navigator.mediaDevices;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { gum++; return Promise.reject(new Error("should not be called")); } } });
      window.AplusNative = {
        micPermission: () => "granted",
        requestMicPermission: () => {},
        sampleRecStart: () => { calls.push("start"); return true; },
        sampleRecStop: () => { calls.push("stop"); },
        sampleRecCancel: () => { calls.push("cancel"); }
      };
      const ptr = (type, id) => recBtn.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: id, pointerType: "touch" }));
      ptr("pointerdown", 95);
      const holding = { status: document.getElementById("play-sample-status").textContent.trim(), recording: S.sample.state().recording, calls: calls.slice() };
      ptr("pointerup", 95);
      const released = { status: document.getElementById("play-sample-status").textContent.trim(), calls: calls.slice() };
      // 0.3 s at 16 kHz: silence, a tone, silence. Trim should drop the silent ends.
      const sr = 16000, n = Math.round(sr * 0.3);
      const bytes = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        const tsec = i / sr;
        const v = (tsec > 0.1 && tsec < 0.2) ? Math.round(12000 * Math.sin(2 * Math.PI * 440 * tsec)) : 0;
        bytes[i * 2] = v & 0xFF;
        bytes[i * 2 + 1] = (v >> 8) & 0xFF;
      }
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      window.aplusNativeSample(sr, btoa(bin));
      await new Promise((r) => setTimeout(r, 200));
      const saved = {
        voice: S.voice(),
        state: S.sample.state(),
        status: document.getElementById("play-sample-status").textContent.trim(),
        clearHidden: document.getElementById("play-sample-clear").hidden
      };
      ptr("pointerdown", 96);
      ptr("pointerup", 96);
      window.aplusNativeSampleError("Recording too short — hold Record a bit longer.");
      const errored = {
        status: document.getElementById("play-sample-status").textContent.trim(),
        recording: S.sample.state().recording,
        hasSample: S.sample.state().hasSample,
        voice: S.voice(),
        label: recBtn.textContent.trim()
      };
      const gumCalls = gum;
      delete window.AplusNative;
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMD });
      await S.sample.clear();
      S.setVoice("soft-piano");
      return { decoded, holding, released, saved, errored, gumCalls };
    });
    check("play: Android native recorder decodes PCM, trims, activates the unsaved clip, and errors reset cleanly",
      nativeSample.decoded.length === 5
        && Math.abs(nativeSample.decoded[0]) < 1e-9
        && Math.abs(nativeSample.decoded[1] - 0.5) < 1e-6
        && Math.abs(nativeSample.decoded[2] + 0.5) < 1e-6
        && Math.abs(nativeSample.decoded[3] + 1) < 1e-6
        && Math.abs(nativeSample.decoded[4] - 32767 / 32768) < 1e-6
        && nativeSample.holding.status === "Recording…" && nativeSample.holding.recording === true
        && nativeSample.holding.calls.join(",") === "start"
        && nativeSample.released.calls.join(",") === "start,stop"
        && nativeSample.released.status === "Saving sample…"
        && nativeSample.gumCalls === 0
        && nativeSample.saved.voice === "sample" && nativeSample.saved.state.hasSample === true
        && nativeSample.saved.state.duration > 0.1 && nativeSample.saved.state.duration < 0.2
        && nativeSample.saved.clearHidden === false
        && /^Recorded \(0\.[12]s\) — tap Save to keep$/.test(nativeSample.saved.status)
        && nativeSample.errored.status === "Recording too short — hold Record a bit longer."
        && nativeSample.errored.recording === false && nativeSample.errored.hasSample === true
        && nativeSample.errored.voice === "sample" && nativeSample.errored.label === "Hold to record",
      JSON.stringify(nativeSample));
    const savedLib = await (async () => {
      const q = await browser.newPage();
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.sound && window.__pfTest.sound.sample, { timeout: 8000 });
      await q.evaluate(() => new Promise((resolve) => {
        const req = indexedDB.deleteDatabase("aplus.sample.v1");
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      }));
      await q.evaluate(() => { localStorage.removeItem("aplus.sound.v1"); });
      await q.reload({ waitUntil: "domcontentloaded" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.sound.sample.library().loaded, { timeout: 8000 });
      await openPlaySheet(q, "sound");
      const out = await q.evaluate(async () => {
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }
        const S = window.__pfTest.sound;
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const $ = (id) => document.getElementById(id);
        const toneRadios = () => [...document.querySelectorAll('#play-voice input[name="play-voice"]')];
        const sampleRadios = () => [...document.querySelectorAll('#play-samples-list input[name="play-samples"]')];
        const ui = () => ({
          voice: S.voice(),
          lib: S.sample.library(),
          tones: toneRadios().filter((r) => r.checked).map((r) => r.value),
          samples: sampleRadios().filter((r) => r.checked).map((r) => r.parentElement.textContent.trim()),
          names: sampleRadios().map((r) => r.parentElement.textContent.trim()),
          empty: !$("play-samples-empty").hidden,
          save: !$("play-sample-save").hidden,
          clear: !$("play-sample-clear").hidden,
          del: !$("play-sample-delete").hidden,
          rename: !$("play-sample-rename").hidden,
          nameRow: !$("play-sample-name-row").hidden,
          status: $("play-sample-status").textContent.trim()
        });
        const pickTone = (v) => { const el = document.querySelector('#play-voice input[value="' + v + '"]'); el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); };
        const pickSample = (i) => { const el = sampleRadios()[i]; el.checked = true; el.dispatchEvent(new Event("change", { bubbles: true })); };
        const tone = (hz, sec, amp) => { const a = new Float32Array(Math.round(44100 * sec)); for (let i = 0; i < a.length; i++) a[i] = amp * Math.sin(2 * Math.PI * hz * i / 44100); return a; };
        const idbAll = () => new Promise((resolve) => {
          const req = indexedDB.open("aplus.sample.v1", 1);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("samples", "readonly");
            const store = tx.objectStore("samples");
            const k = store.getAllKeys(), v = store.getAll();
            tx.oncomplete = () => { db.close(); resolve(k.result.map((key, i) => ({ key, id: v.result[i].id, name: v.result[i].name, rate: v.result[i].sampleRate, pcm: !!(v.result[i].pcm && v.result[i].pcm.length), dur: v.result[i].duration, created: !!v.result[i].createdAt }))); };
          };
          req.onerror = () => resolve(null);
        });
        // Play a key and see what sounded: buffer source (sample) with its rate, or oscillators (synth).
        if (!window.__ap60Spy) {
          window.__ap60Spy = [];
          const bs = AudioBufferSourceNode.prototype.start;
          AudioBufferSourceNode.prototype.start = function (...a) {
            window.__ap60Spy.push({ kind: "buffer", rate: this.__ap60Rate != null ? this.__ap60Rate : this.playbackRate.value, len: this.buffer ? this.buffer.duration : 0 });
            return bs.apply(this, a);
          };
          const set = AudioParam.prototype.setValueAtTime;
          AudioParam.prototype.setValueAtTime = function (v, at) {
            // Remember the rate scheduled on a sample source's playbackRate.
            if (window.__ap60Src && this === window.__ap60Src.playbackRate) window.__ap60Src.__ap60Rate = v;
            return set.call(this, v, at);
          };
          const cbs = BaseAudioContext.prototype.createBufferSource;
          BaseAudioContext.prototype.createBufferSource = function (...a) { const s = cbs.apply(this, a); window.__ap60Src = s; return s; };
          const os = OscillatorNode.prototype.start;
          OscillatorNode.prototype.start = function (...a) { window.__ap60Spy.push({ kind: "osc" }); return os.apply(this, a); };
        }
        const playKey = async (n) => {
          window.__ap60Spy.length = 0;
          const key = document.querySelector('#keyboard .key[data-note="' + n + '"]');
          const pe = (type) => key.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 77, pointerType: "touch" }));
          pe("pointerdown");
          await wait(30);
          pe("pointerup");
          await wait(30);
          const s = window.__ap60Spy.slice();
          return { buffer: s.filter((x) => x.kind === "buffer").length, osc: s.filter((x) => x.kind === "osc").length,
            rate: (s.find((x) => x.kind === "buffer") || {}).rate, len: (s.find((x) => x.kind === "buffer") || {}).len };
        };
        if ($("btn-sound").getAttribute("aria-pressed") !== "true") $("btn-sound").click();
        const toneList = document.querySelector("#play-voice .play-voice-list");
        const samplesList = $("play-samples-list");
        // Each section scrolls; only one is shown at a time, so unhide it just long enough to read the style.
        const scrollOf = (id) => { const el = $(id), was = el.hidden; el.hidden = false; const v = getComputedStyle(el).overflowY; el.hidden = was; return v; };
        const lists = {
          toneLegend: document.querySelector("#play-voice legend").textContent.trim(),
          samplesLegend: document.querySelector("#play-samples legend").textContent.trim(),
          samplesRole: samplesList.getAttribute("role") + ":" + samplesList.getAttribute("aria-label"),
          toneLabels: [...toneList.querySelectorAll("label")].map((l) => l.textContent.trim()),
          sampleRadio: !!document.querySelector('#play-voice input[value="sample"]'),
          samplesBelowTone: !!(document.getElementById("play-voice").compareDocumentPosition(document.getElementById("play-samples")) & Node.DOCUMENT_POSITION_FOLLOWING),
          recorderBelowSamples: !!(document.getElementById("play-samples").compareDocumentPosition($("play-sample")) & Node.DOCUMENT_POSITION_FOLLOWING),
          toneDir: getComputedStyle(toneList).flexDirection, toneScroll: scrollOf("play-voice"),
          samplesScroll: scrollOf("play-samples")
        };
        const initial = ui();
      { const t = document.querySelector('#play-sound-tab-row input[value="samples"]'); if (t) { t.checked = true; t.dispatchEvent(new Event("change", { bubbles: true })); } }

        // Native bridge recording -> unsaved draft is active and playable.
        pickTone("organ");
        const calls = [];
        const origMD = navigator.mediaDevices;
        let gum = 0;
        Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { gum++; return Promise.reject(new Error("no")); } } });
        window.AplusNative = { micPermission: () => "granted", requestMicPermission: () => {},
          sampleRecStart: () => { calls.push("start"); return true; }, sampleRecStop: () => { calls.push("stop"); }, sampleRecCancel: () => { calls.push("cancel"); } };
        const recBtn = $("play-sample-record");
        const ptr = (type, id) => recBtn.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: id, pointerType: "touch" }));
        const nativePcm = (sec, hz) => {
          const sr = 16000, n = Math.round(sr * (sec + 0.2)), bytes = new Uint8Array(n * 2);
          for (let i = 0; i < n; i++) {
            const ts = i / sr;
            const v = (ts > 0.1 && ts < 0.1 + sec) ? Math.round(12000 * Math.sin(2 * Math.PI * hz * ts)) : 0;
            bytes[i * 2] = v & 0xFF; bytes[i * 2 + 1] = (v >> 8) & 0xFF;
          }
          let bin = ""; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return { sr, b64: btoa(bin) };
        };
        ptr("pointerdown", 201); ptr("pointerup", 201);
        const a = nativePcm(0.8, 330);
        window.aplusNativeSample(a.sr, a.b64);
        await wait(150);
        const nativeDraft = ui();
        const nativeDraftPlay = await playKey(71);
        const nativeIdb = await idbAll();

        // A finished recording shows the inline name row prefilled, without focusing it; only one Save is visible.
        const autoName = { ui: ui(), value: $("play-sample-name").value, focused: document.activeElement === $("play-sample-name") };
        $("play-sample-name-cancel").click();
        const nameCancel = ui();
        // Save reopens the name row, focused and selected.
        $("play-sample-save").click();
        const nameOpen = { ui: ui(), value: $("play-sample-name").value, focused: document.activeElement === $("play-sample-name"),
          sel: [$("play-sample-name").selectionStart, $("play-sample-name").selectionEnd] };
        $("play-sample-name").value = "Keys";
        $("play-sample-name-row").requestSubmit();
        await wait(150);
        const oneTapSave = ui();
        const oneTapIdb = await idbAll();
        // Put the default name back so the later checks keep their expected names.
        $("play-sample-rename").click();
        $("play-sample-name").value = "Sample 1";
        $("play-sample-name-row").requestSubmit();
        await wait(150);
        await wait(150);
        const saved1 = ui();
        const saved1Idb = await idbAll();
        const saved1Play = await playKey(60);

        // Switching: built-in tone unselects the sample and hides Delete; selecting the sample again restores it.
        pickTone("electric-piano");
        const toneAfterSample = ui();
        const tonePlay = await playKey(60);
        pickSample(0);
        const sampleAgain = ui();

        // Browser path: getUserMedia + MediaRecorder -> draft -> Clear restores the previous tone.
        delete window.AplusNative;
        const wavBlob = (hz, sec) => {
          const sr = 44100, n = Math.round(sr * sec), buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
          const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
          str(0, "RIFF"); dv.setUint32(4, 36 + n * 2, true); str(8, "WAVE"); str(12, "fmt "); dv.setUint32(16, 16, true);
          dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true);
          dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); str(36, "data"); dv.setUint32(40, n * 2, true);
          for (let i = 0; i < n; i++) { const ts = i / sr; const v = (ts > 0.05 && ts < sec - 0.05) ? 0.4 * Math.sin(2 * Math.PI * hz * ts) : 0; dv.setInt16(44 + i * 2, Math.round(v * 32767), true); }
          return new Blob([buf], { type: "audio/wav" });
        };
        let stopped = 0;
        Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => { gum++; return Promise.resolve({ getTracks: () => [{ stop: () => { stopped++; } }] }); } } });
        const RealMR = window.MediaRecorder;
        function FakeMR(stream) { this.stream = stream; this.state = "inactive"; this.mimeType = "audio/wav"; }
        FakeMR.isTypeSupported = () => true;
        FakeMR.prototype.start = function () { this.state = "recording"; };
        FakeMR.prototype.stop = function () {
          this.state = "inactive";
          const self = this;
          setTimeout(() => {
            if (self.ondataavailable) self.ondataavailable({ data: wavBlob(520, 0.6) });
            if (self.onstop) self.onstop();
          }, 0);
        };
        window.MediaRecorder = FakeMR;
        pickTone("organ");
        ptr("pointerdown", 202);
        await wait(80);
        const browserHolding = S.sample.state().recording;
        ptr("pointerup", 202);
        await wait(400);
        window.MediaRecorder = RealMR;
        const browserDraft = ui();
        const browserDraftPlay = await playKey(60);
        $("play-sample-clear").click();
        const browserCleared = ui();
        const browserClearedPlay = await playKey(60);

        // Second recording saved with a custom name.
        await S.sample.loadPcm([tone(520, 0.3, 0.4)], 44100);
        const draft2 = ui();
        // Choosing a tone while a draft exists keeps the draft available.
        pickTone("soft-piano");
        const toneKeepsDraft = ui();
        $("play-sample-save").click();
        const default2 = $("play-sample-name").value;
        $("play-sample-name").value = "Bell";
        $("play-sample-name-row").requestSubmit();
        await wait(150);
        const saved2 = ui();
        const saved2Play = await playKey(62);
        pickSample(0);
        const firstAgain = ui();
        const firstAgainPlay = await playKey(60);

        // Rename the selected saved sample (Sample 1).
        const renameShown = ui();
        $("play-sample-rename").click();
        const renameOpen = { ui: ui(), value: $("play-sample-name").value, focused: document.activeElement === $("play-sample-name"),
          sel: [$("play-sample-name").selectionStart, $("play-sample-name").selectionEnd],
          submit: $("play-sample-name-save").textContent.trim() };
        $("play-sample-name").value = "Nope";
        $("play-sample-name-cancel").click();
        const renameCancel = ui();
        $("play-sample-rename").click();
        $("play-sample-name").value = "Changed";
        $("play-sample-name").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        const renameEscape = { ui: ui(), sheetOpen: document.getElementById("btn-sound").getAttribute("aria-pressed") };
        $("play-sample-rename").click();
        $("play-sample-name").value = "  Piano Keys  ";
        $("play-sample-name-row").requestSubmit();
        await wait(150);
        const renamed = ui();
        const renamedIdb = await idbAll();
        const gumCalls = gum;
        Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: origMD });
        return { lists, initial, nativeDraft, nativeDraftPlay, nativeIdb, nameOpen, nameCancel, saved1, saved1Idb, saved1Play,
          toneAfterSample, tonePlay, sampleAgain, browserHolding, browserDraft, browserDraftPlay, browserCleared, browserClearedPlay,
          draft2, toneKeepsDraft, default2, saved2, saved2Play, firstAgain, firstAgainPlay, gumCalls, calls,
          autoName, oneTapSave, oneTapIdb, renameShown, renameOpen, renameCancel, renameEscape, renamed, renamedIdb };
      });

      // Reload: saved samples persist and the selected one stays active.
      await q.reload({ waitUntil: "domcontentloaded" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.sound.sample.library().loaded, { timeout: 8000 });
      await openPlaySheet(q, "sound");
      const readUi = () => q.evaluate(() => {
        const S = window.__pfTest.sound;
        return {
          voice: S.voice(), lib: S.sample.library(),
          tones: [...document.querySelectorAll('#play-voice input[name="play-voice"]')].filter((r) => r.checked).map((r) => r.value),
          samples: [...document.querySelectorAll('#play-samples-list input[name="play-samples"]')].filter((r) => r.checked).map((r) => r.parentElement.textContent.trim()),
          names: [...document.querySelectorAll('#play-samples-list input[name="play-samples"]')].map((r) => r.parentElement.textContent.trim()),
          del: !document.getElementById("play-sample-delete").hidden,
          save: !document.getElementById("play-sample-save").hidden,
          status: document.getElementById("play-sample-status").textContent.trim(),
          pref: JSON.parse(localStorage.getItem("aplus.sound.v1") || "{}")
        };
      });
      const reloaded = await readUi();
      const reloadPlay = await q.evaluate(async () => {
        const key = document.querySelector('#keyboard .key[data-note="60"]');
        if (document.getElementById("btn-sound").getAttribute("aria-pressed") !== "true") document.getElementById("btn-sound").click();
        let buffers = 0;
        const bs = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...a) { buffers++; return bs.apply(this, a); };
        const pe = (type) => key.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 78, pointerType: "touch" }));
        pe("pointerdown");
        await new Promise((r) => setTimeout(r, 40));
        pe("pointerup");
        AudioBufferSourceNode.prototype.start = bs;
        return buffers;
      });

      // Delete the selected sample: removed from list and IndexedDB, previous tone (last built-in) returns.
      const deleted = await q.evaluate(async () => {
        document.getElementById("play-sample-delete").click();
        await new Promise((r) => setTimeout(r, 150));
        const S = window.__pfTest.sound;
        const rows = await new Promise((resolve) => {
          const req = indexedDB.open("aplus.sample.v1", 1);
          req.onsuccess = () => { const db = req.result; const tx = db.transaction("samples", "readonly"); const v = tx.objectStore("samples").getAll(); tx.oncomplete = () => { db.close(); resolve(v.result.map((x) => x.name)); }; };
        });
        return { voice: S.voice(), lib: S.sample.library(), rows,
          names: [...document.querySelectorAll('#play-samples-list input[name="play-samples"]')].map((r) => r.parentElement.textContent.trim()),
          tones: [...document.querySelectorAll('#play-voice input[name="play-voice"]')].filter((r) => r.checked).map((r) => r.value),
          del: !document.getElementById("play-sample-delete").hidden, hasSample: S.sample.state().hasSample };
      });
      await q.close();

      // Migration: older single sample under key "main", and a missing persisted sample id falls back to Soft Piano.
      const m = await browser.newPage();
      await m.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await m.waitForFunction(() => window.__pfTest && window.__pfTest.sound.sample.library().loaded, { timeout: 8000 });
      await m.evaluate(() => new Promise((resolve) => {
        const del = indexedDB.deleteDatabase("aplus.sample.v1");
        del.onsuccess = del.onerror = del.onblocked = () => {
          const req = indexedDB.open("aplus.sample.v1", 1);
          req.onupgradeneeded = () => { req.result.createObjectStore("samples"); };
          req.onsuccess = () => {
            const db = req.result, tx = db.transaction("samples", "readwrite");
            const ch = new Float32Array(4410); for (let i = 0; i < ch.length; i++) ch[i] = 0.3 * Math.sin(2 * Math.PI * 261.63 * i / 44100);
            tx.objectStore("samples").put({ channels: [ch], sampleRate: 44100, duration: 0.1 }, "main");
            tx.oncomplete = () => { db.close(); localStorage.setItem("aplus.sound.v1", JSON.stringify({ on: true, volume: 0.8, voice: "sample" })); resolve(); };
          };
        };
      }));
      await m.reload({ waitUntil: "domcontentloaded" });
      await m.waitForFunction(() => window.__pfTest && window.__pfTest.sound.sample.library().loaded, { timeout: 8000 });
      const migrated = await m.evaluate(() => new Promise((resolve) => {
        const S = window.__pfTest.sound;
        const req = indexedDB.open("aplus.sample.v1", 1);
        req.onsuccess = () => { const db = req.result; const tx = db.transaction("samples", "readonly"); const st = tx.objectStore("samples"); const k = st.getAllKeys(), v = st.getAll();
          tx.oncomplete = () => { db.close(); resolve({ voice: S.voice(), lib: S.sample.library(), keys: k.result, names: v.result.map((x) => x.name),
            listNames: [...document.querySelectorAll('#play-samples-list input')].map((r) => r.parentElement.textContent.trim()) }); }; };
      }));
      await m.evaluate(() => { localStorage.setItem("aplus.sound.v1", JSON.stringify({ on: true, volume: 0.8, voice: "sample", sampleId: "missing-id" })); });
      await m.reload({ waitUntil: "domcontentloaded" });
      await m.waitForFunction(() => window.__pfTest && window.__pfTest.sound.sample.library().loaded, { timeout: 8000 });
      const missing = await m.evaluate(() => ({ voice: window.__pfTest.sound.voice(), lib: window.__pfTest.sound.sample.library(),
        tones: [...document.querySelectorAll('#play-voice input[name="play-voice"]')].filter((r) => r.checked).map((r) => r.value),
        names: [...document.querySelectorAll('#play-samples-list input')].map((r) => r.parentElement.textContent.trim()) }));
      await m.close();
      return { ...out, reloaded, reloadPlay, deleted, migrated, missing };
    })();
    const L = savedLib.lists;
    check("play: Sound has separate Tone (built-ins) and Samples scrollable lists, recorder below",
      L.toneLegend === "Tone" && L.samplesLegend === "Samples" && L.samplesRole === "radiogroup:Samples"
        && L.toneLabels.join(",") === "Soft Piano,Electric Piano,Organ" && L.sampleRadio === false
        && L.samplesBelowTone && L.recorderBelowSamples
        && L.toneDir === "column" && (L.toneScroll === "auto" || L.toneScroll === "scroll")
        && (L.samplesScroll === "auto" || L.samplesScroll === "scroll")
        && savedLib.initial.empty === true && savedLib.initial.names.length === 0 && savedLib.initial.save === false
        && savedLib.initial.clear === false && savedLib.initial.del === false,
      JSON.stringify({ L, initial: savedLib.initial }));
    const nd = savedLib.nativeDraft;
    check("play: native recording becomes an unsaved draft that plays on the keyboard, with no Tone or sample selected",
      nd.voice === "sample" && nd.lib.draft === true && nd.lib.draftActive === true && nd.tones.length === 0 && nd.samples.length === 0
        && nd.save === false && nd.nameRow === true && nd.clear === true && nd.del === false && nd.rename === false
        && /^Recorded \(0\.[89]s\) — tap Save to keep$/.test(nd.status)
        && savedLib.nativeDraftPlay.buffer === 1 && savedLib.nativeDraftPlay.osc === 0 && Math.abs(savedLib.nativeDraftPlay.rate - Math.pow(2, 11 / 12)) < 1e-6
        && savedLib.nativeIdb.length === 0 && savedLib.gumCalls === 1,
      JSON.stringify({ nd, play: savedLib.nativeDraftPlay, idb: savedLib.nativeIdb, gum: savedLib.gumCalls }));
    check("play: a finished recording shows the inline name field prefilled with Sample 1 right away, unfocused, with one Save; Cancel keeps the draft and brings back Save",
      savedLib.autoName.ui.nameRow === true && savedLib.autoName.value === "Sample 1" && savedLib.autoName.focused === false
        && savedLib.autoName.ui.save === false && savedLib.autoName.ui.clear === true
        && savedLib.nameCancel.nameRow === false && savedLib.nameCancel.save === true && savedLib.nameCancel.lib.draft === true && savedLib.nameCancel.voice === "sample",
      JSON.stringify({ auto: savedLib.autoName, cancel: savedLib.nameCancel }));
    check("play: Save reopens the inline name field prefilled with Sample 1, focused and selected; typing a name and saving stores it in one tap",
      savedLib.nameOpen.ui.nameRow === true && savedLib.nameOpen.value === "Sample 1" && savedLib.nameOpen.focused
        && savedLib.nameOpen.sel[0] === 0 && savedLib.nameOpen.sel[1] === "Sample 1".length && savedLib.nameOpen.ui.save === false
        && savedLib.oneTapSave.names.join(",") === "Keys" && savedLib.oneTapSave.samples.join(",") === "Keys"
        && savedLib.oneTapSave.lib.draft === false && savedLib.oneTapSave.nameRow === false
        && savedLib.oneTapIdb.length === 1 && savedLib.oneTapIdb[0].name === "Keys",
      JSON.stringify({ open: savedLib.nameOpen, saved: savedLib.oneTapSave, idb: savedLib.oneTapIdb }));
    check("play: saving the draft stores the named sample in IndexedDB, lists it, and selects it",
      savedLib.saved1.names.join(",") === "Sample 1" && savedLib.saved1.samples.join(",") === "Sample 1" && savedLib.saved1.tones.length === 0
        && savedLib.saved1.lib.draft === false && savedLib.saved1.voice === "sample" && savedLib.saved1.del === true
        && savedLib.saved1.save === false && savedLib.saved1.clear === false && savedLib.saved1.empty === false
        && savedLib.saved1.rename === true && savedLib.saved1.nameRow === false
        && savedLib.saved1Idb.length === 1 && savedLib.saved1Idb[0].name === "Sample 1" && savedLib.saved1Idb[0].id === savedLib.saved1Idb[0].key
        && savedLib.saved1Idb[0].pcm && savedLib.saved1Idb[0].rate === 16000 && savedLib.saved1Idb[0].created
        && savedLib.saved1Play.buffer === 1 && savedLib.saved1Play.osc === 0,
      JSON.stringify({ saved1: savedLib.saved1, idb: savedLib.saved1Idb, play: savedLib.saved1Play }));
    check("play: a built-in Tone unselects the saved sample and hides Delete; reselecting the sample plays it",
      savedLib.toneAfterSample.voice === "electric-piano" && savedLib.toneAfterSample.tones.join(",") === "electric-piano"
        && savedLib.toneAfterSample.samples.length === 0 && savedLib.toneAfterSample.del === false && savedLib.toneAfterSample.rename === false
        && savedLib.tonePlay.osc > 0 && savedLib.tonePlay.buffer === 0
        && savedLib.sampleAgain.voice === "sample" && savedLib.sampleAgain.samples.join(",") === "Sample 1"
        && savedLib.sampleAgain.tones.length === 0 && savedLib.sampleAgain.del === true,
      JSON.stringify({ tone: savedLib.toneAfterSample, tonePlay: savedLib.tonePlay, again: savedLib.sampleAgain }));
    check("play: browser MediaRecorder recording makes a playable draft, and Clear returns to the previous tone",
      savedLib.browserHolding === true
        && savedLib.browserDraft.voice === "sample" && savedLib.browserDraft.lib.draft === true && savedLib.browserDraft.tones.length === 0
        && savedLib.browserDraft.samples.length === 0 && !savedLib.browserDraft.save && savedLib.browserDraft.nameRow && savedLib.browserDraft.clear
        && /^Recorded \(0\.[3-6]s\) — tap Save to keep$/.test(savedLib.browserDraft.status)
        && savedLib.browserDraftPlay.buffer === 1 && savedLib.browserDraftPlay.osc === 0
        && savedLib.browserCleared.voice === "organ" && savedLib.browserCleared.tones.join(",") === "organ"
        && savedLib.browserCleared.lib.draft === false && savedLib.browserCleared.save === false
        && savedLib.browserCleared.samples.join(",") === ""
        && savedLib.browserClearedPlay.osc > 0 && savedLib.browserClearedPlay.buffer === 0,
      JSON.stringify({ holding: savedLib.browserHolding, draft: savedLib.browserDraft, play: savedLib.browserDraftPlay, cleared: savedLib.browserCleared, clearedPlay: savedLib.browserClearedPlay }));
    check("play: second sample saves under a custom name; samples switch between each other",
      savedLib.draft2.lib.draft === true && savedLib.toneKeepsDraft.voice === "soft-piano" && savedLib.toneKeepsDraft.lib.draft === true
        && savedLib.toneKeepsDraft.save === true && savedLib.toneKeepsDraft.samples.length === 0
        && savedLib.default2 === "Sample 2"
        && savedLib.saved2.names.join(",") === "Sample 1,Bell" && savedLib.saved2.samples.join(",") === "Bell" && savedLib.saved2.del === true
        && savedLib.saved2Play.buffer === 1 && Math.abs(savedLib.saved2Play.rate - Math.pow(2, 2 / 12)) < 1e-6
        && savedLib.firstAgain.samples.join(",") === "Sample 1" && savedLib.firstAgain.tones.length === 0
        && savedLib.firstAgainPlay.buffer === 1 && Math.abs(savedLib.firstAgainPlay.len - savedLib.saved1Play.len) < 1e-6,
      JSON.stringify({ d2: savedLib.draft2, keep: savedLib.toneKeepsDraft, def2: savedLib.default2, s2: savedLib.saved2, p2: savedLib.saved2Play, first: savedLib.firstAgain, fp: savedLib.firstAgainPlay, p1: savedLib.saved1Play }));
    check("play: a selected saved sample shows Rename next to Delete; Rename opens the name field with its current name, focused and selected",
      savedLib.renameShown.samples.join(",") === "Sample 1" && savedLib.renameShown.rename === true && savedLib.renameShown.del === true
        && savedLib.renameOpen.ui.nameRow === true && savedLib.renameOpen.value === "Sample 1" && savedLib.renameOpen.focused
        && savedLib.renameOpen.sel[0] === 0 && savedLib.renameOpen.sel[1] === "Sample 1".length
        && savedLib.renameOpen.ui.save === false,
      JSON.stringify({ shown: savedLib.renameShown, open: savedLib.renameOpen }));
    check("play: Cancel or Escape on rename leaves the name unchanged; submitting renames the sample in the list and IndexedDB",
      savedLib.renameCancel.nameRow === false && savedLib.renameCancel.names.join(",") === "Sample 1,Bell"
        && savedLib.renameEscape.ui.nameRow === false && savedLib.renameEscape.ui.names.join(",") === "Sample 1,Bell"
        && savedLib.renamed.names.join(",") === "Piano Keys,Bell" && savedLib.renamed.samples.join(",") === "Piano Keys"
        && savedLib.renamed.nameRow === false && savedLib.renamed.rename === true && /^Renamed to “Piano Keys”$/.test(savedLib.renamed.status)
        && savedLib.renamedIdb.map((x) => x.name).sort().join(",") === "Bell,Piano Keys",
      JSON.stringify({ cancel: savedLib.renameCancel, esc: savedLib.renameEscape, renamed: savedLib.renamed, idb: savedLib.renamedIdb }));
    check("play: saved samples and the selected sample persist across reload and play",
      savedLib.reloaded.names.join(",") === "Piano Keys,Bell" && savedLib.reloaded.samples.join(",") === "Piano Keys"
        && savedLib.reloaded.voice === "sample" && savedLib.reloaded.tones.length === 0 && savedLib.reloaded.del === true
        && savedLib.reloadPlay >= 1,
      JSON.stringify({ reloaded: savedLib.reloaded, play: savedLib.reloadPlay }));
    check("play: Delete removes the selected saved sample from the list and IndexedDB and restores the previous tone",
      savedLib.deleted.names.join(",") === "Bell" && savedLib.deleted.rows.join(",") === "Bell"
        && savedLib.deleted.voice !== "sample" && savedLib.deleted.tones.length === 1 && savedLib.deleted.del === false
        && savedLib.deleted.lib.activeId === null,
      JSON.stringify(savedLib.deleted));
    check("play: an older single stored sample migrates to Sample 1 and stays selected; a missing sample id falls back to Soft Piano",
      savedLib.migrated.names.join(",") === "Sample 1" && savedLib.migrated.keys.indexOf("main") === -1
        && savedLib.migrated.listNames.join(",") === "Sample 1" && savedLib.migrated.voice === "sample"
        && savedLib.missing.voice === "soft-piano" && savedLib.missing.tones.join(",") === "soft-piano"
        && savedLib.missing.names.join(",") === "Sample 1",
      JSON.stringify({ migrated: savedLib.migrated, missing: savedLib.missing }));
    await p.click("#play-menu-back");
    await p.click("#play-menu-test");
    const tabK = await sheetTabInfo();
    await p.evaluate(() => { window.__pfTest.play.setSheet(false); window.__pfTest.play.setSheet(true); });
    const tabRe = await sheetTabInfo();
    check("play: Connection opens the connection panel, and closing the sheet returns to the main menu list",
      tabK.selected === "test" && tabK.title === "Connection" && tabK.saved === null && tabK.panels.test === true && tabK.panels.sound === false && tabK.midi === true && tabK.back === true
        && tabRe.selected === "menu" && tabRe.menu === true && tabRe.back === false && tabRe.saved === null && tabRe.panels.test === false,
      JSON.stringify({ tabK, tabRe }));
    await showPlaySheetTab("test");
    const pressMap = await p.evaluate(() => {
      const d = window.__pfTest.play.pressDepth, drop = window.__pfTest.play.pressDrop;
      return { z: d(0), one: d(1), mid: d(80), top: d(127), over: d(200),
        drop0: drop(0, 40), drop127: drop(127, 40), drop80: drop(80, 40) };
    });
    check("play: press depth is velocity / 127, and the front edge drops that share of the face",
      pressMap.z === 0 && pressMap.one === 1 / 127 && pressMap.mid === 80 / 127 && pressMap.top === 1 && pressMap.over === 1
        && pressMap.drop0 === 0 && pressMap.drop127 === 40 && Math.abs(pressMap.drop80 - 40 * 80 / 127) < 1e-9,
      JSON.stringify(pressMap));
    const geoMap = await p.evaluate(() => {
      const kb = document.getElementById("keyboard");
      const white = kb.querySelector(".key.white");
      const black = kb.querySelector(".key.black");
      const wr = white && white.getBoundingClientRect();
      const br = black && black.getBoundingClientRect();
      const share = (wr && br && wr.height) ? br.height / wr.height : 0;
      const P = window.__pfTest.play.prop;
      return {
        cssKeys: !!(white && black),
        no3d: !document.querySelector("#keyboard canvas.kb-3d-canvas"),
        blackLen: P.blackLen(),
        blackShort: share > 0.45 && share < 0.85,
        share,
        keyCount: kb.querySelectorAll(".key").length
      };
    });
    check("play: the 2D piano uses CSS keys with short black keys and no 3D canvas",
      geoMap.cssKeys && geoMap.no3d && geoMap.blackLen >= 0.6 && geoMap.blackLen <= 0.65
        && geoMap.blackShort && geoMap.keyCount > 0,
      JSON.stringify(geoMap));
    const pressAng = await p.evaluate(() => {
      const a = window.__pfTest.play.pressAngle, max = window.__pfTest.play.maxPressAngle();
      return { z: a(0), one: a(1), mid: a(80), top: a(127), over: a(200), max };
    });
    check("play: press angle is velocity / 127 of max travel around the back pivot",
      pressAng.z === 0 && Math.abs(pressAng.one - pressAng.max / 127) < 1e-12
        && Math.abs(pressAng.mid - pressAng.max * 80 / 127) < 1e-12
        && pressAng.top === pressAng.max && pressAng.over === pressAng.max && pressAng.max > 0,
      JSON.stringify(pressAng));
    const camMap = await p.evaluate(() => {
      const cam = window.__pfTest.play.camera && window.__pfTest.play.camera();
      const map = window.__pfTest.play.handleCamera && window.__pfTest.play.handleCamera();
      const g = window.__pfTest.play.geometry();
      return {
        renderer: g ? g.renderer : window.__pfTest.play.renderer(), cam, map,
        fit: cam && Math.abs(cam.backErr) <= 2.5 && Math.abs(cam.frontErr) <= 2.5 && Math.abs(cam.bottomErr) <= 2.5 && Math.abs(cam.widthErr) <= 4,
        blackBack: cam && cam.backErr >= -0.6,
        handle: map && map.faceB > map.faceA && map.pitchB < map.pitchA
      };
    });
    check("play: 3D camera maps the height and front-edge handles onto the back edge and front face",
      camMap.renderer !== "3d" || (camMap.fit && camMap.handle && camMap.blackBack),
      JSON.stringify(camMap));
    const propMap = await p.evaluate(() => {
      const P = window.__pfTest.play.prop;
      const d = P.defaults();
      const land = matchMedia("(orientation: landscape) and (max-height: 540px)").matches;
      const cap = land ? d.whiteHLand : d.whiteHPort;
      const h = document.getElementById("play-white-h");
      const b = document.getElementById("play-black-len");
      const reset = document.getElementById("play-key-prop-reset");
      const rows = [...document.querySelectorAll("#play-dims .play-prop-row")].map((row) => {
        const lab = row.querySelector(".play-prop-label");
        return lab ? lab.textContent.trim() : "";
      });
      const resetAfter = reset && rows.length === 2 && reset.compareDocumentPosition(document.getElementById("play-black-len")) & Node.DOCUMENT_POSITION_PRECEDING;
      return {
        defLen: Math.abs(d.blackLen - d.blackLenMm / d.whiteLenMm) < 1e-12,
        defWid: Math.abs(d.width - d.whitePitchMm / d.whiteLenMm) < 1e-12,
        curLen: P.blackLen(), curWid: P.width(), curH: P.whiteH(),
        cap, land,
        nowIsDefault: Math.abs(P.blackLen() - d.blackLen) < 1e-9 && Math.abs(P.whiteH() - cap) < 1e-9,
        clampLenLow: P.clampBlackLen(-1) === d.blackLenMin, clampLenHigh: P.clampBlackLen(9) === d.blackLenMax,
        clampLenBad: P.clampBlackLen("x") === d.blackLen, clampLenMid: P.clampBlackLen(0.55) === 0.55,
        clampWidLow: P.clampWidth(0) === d.widthMin, clampWidHigh: P.clampWidth(1) === d.widthMax,
        clampWidBad: P.clampWidth(null) === d.width,
        clampHLow: P.clampWhiteH(-1, false, 844) === Math.max(d.whiteHMin, d.whiteHMinPx / 844)
          && P.clampWhiteH(0, true, 360) === Math.max(d.whiteHMin, d.whiteHMinPx / 360),
        clampHHigh: P.clampWhiteH(1, false, 844) === d.whiteHPort && P.clampWhiteH(1, true, 360) === d.whiteHLand,
        clampHBad: P.clampWhiteH(null, false, 844) === d.whiteHPort,
        rows,
        resetAfter: !!resetAfter,
        resetLabel: reset && reset.textContent.trim(),
        labels: {
          len: b && b.getAttribute("aria-label"),
          height: h && h.getAttribute("aria-label"),
          heightText: h && h.getAttribute("aria-valuetext"),
          lenText: b && b.getAttribute("aria-valuetext")
        }
      };
    });
    check("play: White Key Length and Black Key Length sliders default, clamp, and are labelled, with Reset under them",
      propMap.defLen && propMap.defWid && propMap.nowIsDefault
        && propMap.clampLenLow && propMap.clampLenHigh && propMap.clampLenBad && propMap.clampLenMid
        && propMap.clampWidLow && propMap.clampWidHigh && propMap.clampWidBad
        && propMap.clampHLow && propMap.clampHHigh && propMap.clampHBad
        && propMap.rows.join(",") === "White Key Length,Black Key Length"
        && propMap.resetAfter && propMap.resetLabel === "Reset"
        && propMap.labels.len === "Black Key Length" && propMap.labels.height === "White Key Length"
        && /of the screen$/.test(propMap.labels.heightText || "") && /of the white key$/.test(propMap.labels.lenText || ""),
      JSON.stringify(propMap));
    const heightLive = await p.evaluate(async () => {
      const kb = document.getElementById("keyboard");
      const h = document.getElementById("play-white-h");
      const b = document.getElementById("play-black-len");
      const reset = document.getElementById("play-key-prop-reset");
      const P = window.__pfTest.play.prop, d = P.defaults();
      const land = matchMedia("(orientation: landscape) and (max-height: 540px)").matches;
      const cap = land ? d.whiteHLand : d.whiteHPort;
      const at = (el) => el.getBoundingClientRect();
      function setSlider(el, v) {
        el.value = String(v);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }
      const h0 = at(kb).height;
      const beforeBlack = getComputedStyle(kb).getPropertyValue("--black-len");
      // Old saved width-only prefs must not break height (stay at the cap default).
      localStorage.setItem("aplus.keyprop.v1", JSON.stringify({ port: { blackLen: 0.5, width: 0.10 }, land: { blackLen: 0.5, width: 0.10 } }));
      window.__pfTest.play.setSheet(false);
      window.__pfTest.play.setSheet(true);
      const afterOld = { h: at(kb).height, share: P.whiteH(), black: P.blackLen(), noWidthEl: !document.getElementById("play-key-width") };
      setSlider(h, cap);
      setSlider(b, d.blackLen);
      const atCap = at(kb).height;
      setSlider(h, P.clampWhiteH(0.12, land, innerHeight));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const atLow = at(kb).height;
      const lowShare = P.whiteH();
      const out = document.getElementById("play-white-h-out") && document.getElementById("play-white-h-out").textContent;
      const aria = h.getAttribute("aria-valuetext");
      reset.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterReset = { h: at(kb).height, share: P.whiteH(), black: P.blackLen() };
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem("aplus.keyprop.v1") || "{}"); } catch (e) {}
      const slot = land ? saved.land : saved.port;
      const outData = {
        h0, atCap, atLow, lowShare, out, aria,
        afterOld,
        afterReset,
        saved: slot,
        capPx: Math.round(cap * innerHeight),
        innerH: innerHeight, cap, land
      };
      // Leave later checks on the default height / black-key share (keep any width from this test out of the way).
      const clean = { blackLen: d.blackLen, width: d.width, whiteH: cap };
      const all = {};
      all[land ? "land" : "port"] = clean;
      localStorage.setItem("aplus.keyprop.v1", JSON.stringify(all));
      reset.click();
      return outData;
    });
    check("play: White Key Length changes the piano height live, ignores old width prefs, and Reset restores both",
      heightLive.afterOld.noWidthEl
        && Math.abs(heightLive.afterOld.h - heightLive.capPx) <= 1 && Math.abs(heightLive.afterOld.share - heightLive.cap) < 1e-9
        && heightLive.afterOld.black === 0.5
        && Math.abs(heightLive.atCap - heightLive.capPx) <= 1
        && heightLive.atLow < heightLive.atCap - 20
        && Math.abs(heightLive.atLow - Math.round(heightLive.lowShare * heightLive.innerH)) <= 1
        && /%/.test(heightLive.out || "") && /of the screen$/.test(heightLive.aria || "")
        && Math.abs(heightLive.afterReset.share - heightLive.cap) < 1e-9
        && Math.abs(heightLive.afterReset.h - heightLive.capPx) <= 1
        && Math.abs(heightLive.afterReset.black - propMap.curLen) < 1e-9
        && heightLive.saved && Math.abs(heightLive.saved.whiteH - heightLive.cap) < 1e-9
        && Math.abs(heightLive.saved.blackLen - propMap.curLen) < 1e-9,
      JSON.stringify(heightLive));
    const propFit = await p.evaluate(async () => {
      const P = window.__pfTest.play.prop, d = P.defaults();
      function camOk() {
        const c = window.__pfTest.play.camera();
        return c && c.backErr >= -0.6 && c.widthErr <= 2 && Math.abs(c.frontErr) <= 6 && Math.abs(c.bottomErr) <= 8;
      }
      function set(len, wid) {
        const b = document.getElementById("play-black-len");
        if (b) {
          b.value = String(len);
          b.dispatchEvent(new Event("input", { bubbles: true }));
          b.dispatchEvent(new Event("change", { bubbles: true }));
        }
        // Width slider was removed; parked 3D still reads the stored width default.
      }
      const trials = [
        ["lenMin", d.blackLenMin, d.width],
        ["lenMax", d.blackLenMax, d.width],
        ["widMin", d.blackLen, d.widthMin],
        ["widMax", d.blackLen, d.widthMax]
      ];
      const out = { renderer: window.__pfTest.play.renderer() };
      for (const [name, len, wid] of trials) {
        set(len, wid);
        const c = window.__pfTest.play.camera();
        out[name] = c && { ok: camOk(), backErr: c.backErr, widthErr: c.widthErr, frontErr: c.frontErr, bottomErr: c.bottomErr, pitchDeg: c.pitchDeg };
      }
      set(d.blackLen, d.width);
      out.restored = Math.abs(P.blackLen() - d.blackLen) < 0.01 && Math.abs(P.width() - d.width) < 0.01 && camOk();
      return out;
    });
    check("play: camera keeps black backs visible and sides unclipped at proportion slider extremes",
      (propFit.renderer !== "3d" || (propFit.lenMin && propFit.lenMin.ok && propFit.lenMax.ok && propFit.widMin.ok && propFit.widMax.ok && propFit.restored)),
      JSON.stringify(propFit));
    const resetAllMap = await p.evaluate(() => {
      const P = window.__pfTest.play.prop, d = P.defaults();
      const landNow = matchMedia("(orientation: landscape) and (max-height: 540px)").matches;
      const cap = landNow ? d.whiteHLand : d.whiteHPort;
      window.__pfTest.play.sheetTab("display");
      document.getElementById("play-display-tab-keyboard").click();
      const tight = document.querySelector('#play-keys input[value="keys"]');
      tight.checked = true;
      tight.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById("play-range-left-inc").click();
      window.__pfTest.color.set("blue", true);
      const h = document.getElementById("play-white-h");
      const b = document.getElementById("play-black-len");
      h.value = String(Math.max(+h.min, cap - 0.1));
      h.dispatchEvent(new Event("input", { bubbles: true }));
      h.dispatchEvent(new Event("change", { bubbles: true }));
      b.value = "0.5";
      b.dispatchEvent(new Event("input", { bubbles: true }));
      b.dispatchEvent(new Event("change", { bubbles: true }));
      const otherKey = landNow ? "port" : "land";
      let all = {};
      try { all = JSON.parse(localStorage.getItem("aplus.keyprop.v1") || "{}"); } catch (e) {}
      all[otherKey] = { blackLen: 0.5, width: all[otherKey] && all[otherKey].width, whiteH: 0.2 };
      localStorage.setItem("aplus.keyprop.v1", JSON.stringify(all));
      const dirty = {
        mode: window.__pfTest.play.keysMode(),
        color: JSON.stringify(window.__pfTest.color.hsb()),
        whiteH: P.whiteH(),
        blackLen: P.blackLen()
      };
      document.getElementById("play-display-reset-all").click();
      let saved = {}, colorSaved = {};
      try { saved = JSON.parse(localStorage.getItem("aplus.keyprop.v1") || "{}"); } catch (e) {}
      try { colorSaved = JSON.parse(localStorage.getItem("aplus.color.v1") || "{}"); } catch (e) {}
      const dims = document.getElementById("play-dims");
      return {
        dirty,
        mode: window.__pfTest.play.keysMode(),
        pref: window.__pfTest.play.keysPref(),
        steps: [document.getElementById("play-range-left-out").textContent, document.getElementById("play-range-right-out").textContent].join("/"),
        radio: (document.querySelector('#play-keys input[name="play-keys"]:checked') || {}).value,
        keysSaved: localStorage.getItem("aplus.playkeys.v1"),
        color: JSON.stringify(window.__pfTest.color.hsb()),
        colorSaved: JSON.stringify(colorSaved),
        colorOut: ["play-hue-out", "play-sat-out", "play-bright-out"].map((id) => document.getElementById(id).textContent.trim()).join(" "),
        valuetext: ["play-hue", "play-sat", "play-bright"].map((id) => document.getElementById(id).getAttribute("aria-valuetext")).join(" "),
        meta: document.querySelector('meta[name="theme-color"]').getAttribute("content"),
        data: document.documentElement.getAttribute("data-color"),
        accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
        whiteH: P.whiteH(),
        blackLen: P.blackLen(),
        cap,
        defLen: d.blackLen,
        portH: saved.port && saved.port.whiteH,
        portLen: saved.port && saved.port.blackLen,
        landH: saved.land && saved.land.whiteH,
        landLen: saved.land && saved.land.blackLen,
        portCap: d.whiteHPort,
        landCap: d.whiteHLand,
        labels: {
          range: document.querySelector("#play-keys legend") && document.querySelector("#play-keys legend").textContent.trim(),
          dims: dims && dims.querySelector("legend") && dims.querySelector("legend").textContent.trim(),
          reset: document.getElementById("play-key-prop-reset") && document.getElementById("play-key-prop-reset").textContent.trim(),
          resetAll: document.getElementById("play-display-reset-all") && document.getElementById("play-display-reset-all").textContent.trim()
        }
      };
    });
    check("play: Reset All restores Range (Octaves 0 / 0), Color, and Dimensions in both orientations",
      resetAllMap.dirty.mode === "keys" && resetAllMap.dirty.color === JSON.stringify({ h: 213, s: 50, b: 97 })
        && Math.abs(resetAllMap.dirty.blackLen - 0.5) < 1e-9
        && resetAllMap.mode === "octaves" && resetAllMap.radio === "octaves" && resetAllMap.keysSaved === JSON.stringify({ mode: "octaves", left: 0, right: 0 })
        && resetAllMap.pref.left === 0 && resetAllMap.pref.right === 0 && resetAllMap.steps === "0/0"
        && resetAllMap.color === JSON.stringify({ h: 32, s: 60, b: 88 }) && resetAllMap.colorSaved === JSON.stringify({ h: 32, s: 60, b: 88, fill: "plain" })
        && resetAllMap.colorOut === "32° 60% 88%" && resetAllMap.valuetext === "32° 60% 88%"
        && resetAllMap.meta === "#14110e" && resetAllMap.data === "amber"
        && resetAllMap.accent.toLowerCase() === "#e0a15a"
        && Math.abs(resetAllMap.whiteH - resetAllMap.cap) < 1e-9
        && Math.abs(resetAllMap.blackLen - resetAllMap.defLen) < 1e-9
        && Math.abs((resetAllMap.portH || 0) - resetAllMap.portCap) < 1e-9
        && Math.abs((resetAllMap.portLen || 0) - resetAllMap.defLen) < 1e-9
        && Math.abs((resetAllMap.landH || 0) - resetAllMap.landCap) < 1e-9
        && Math.abs((resetAllMap.landLen || 0) - resetAllMap.defLen) < 1e-9
        && resetAllMap.labels.range === "Range" && resetAllMap.labels.dims === "Dimensions"
        && resetAllMap.labels.reset === "Reset" && resetAllMap.labels.resetAll === "Reset All",
      JSON.stringify(resetAllMap));
    // Whole Display panel scrolls under a pinned Back | Display | Fullscreen header when taller than the space above the keyboard.
    const dispScroll = {};
    for (const [w, h] of [[390, 844], [844, 390]]) {
      const q = await browser.newPage();
      await q.setViewport({ width: w, height: h, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.play, { timeout: 8000 });
      await openPlaySheet(q, "display");
      await new Promise((r) => setTimeout(r, 200));
      dispScroll[w + "x" + h] = await q.evaluate(() => {
        const card = document.querySelector(".play-sheet-card");
        const panel = document.getElementById("play-panel-display");
        const chrome = document.querySelector(".play-sheet-chrome");
        const reset = document.getElementById("play-display-reset-all");
        const sheet = document.getElementById("play-sheet").getBoundingClientRect();
        const before = chrome.getBoundingClientRect().top;
        card.scrollTop = card.scrollHeight;
        const c = chrome.getBoundingClientRect(), rr = reset.getBoundingClientRect();
        const nested = Array.from(panel.querySelectorAll("*")).filter((e) => {
          const st = getComputedStyle(e);
          return /(auto|scroll)/.test(st.overflowY) && e.scrollHeight > e.clientHeight + 1;
        }).map((e) => e.id || e.className);
        return {
          overflows: card.scrollHeight > card.clientHeight + 1,
          cardScroll: card.scrollTop,
          panelScrollable: /(auto|scroll)/.test(getComputedStyle(card).overflowY),
          chromeBefore: Math.round(before), chromeAfter: Math.round(c.top),
          chromeVisible: c.bottom > sheet.top && c.top < sheet.bottom,
          back: document.getElementById("play-menu-back").getBoundingClientRect().height > 0,
          resetVisible: rr.top >= c.bottom - 1 && rr.bottom <= sheet.bottom + 1,
          resetHit: (function () { const el = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2); return !!el && (el === reset || reset.contains(el)); })(),
          nested,
          sheetBottom: Math.round(sheet.bottom)
        };
      });
      await q.close();
    }
    check("play: the whole Display panel scrolls under the pinned header when taller than the space above the keyboard, with Reset All reachable",
      Object.values(dispScroll).every((d) => d.panelScrollable && d.chromeVisible && d.back && d.nested.length === 0
        && (!d.overflows || (d.cardScroll > 0 && Math.abs(d.chromeAfter - d.chromeBefore) <= 1 && d.resetVisible && d.resetHit))),
      JSON.stringify(dispScroll));

    // Pre-lit cue keys only while playing; Display Highway and Lead-in sliders.
    const cueIdle = await (async () => {
      const q = await browser.newPage();
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await q.evaluate(() => { localStorage.removeItem("aplus.highway.v1"); });
      await q.reload({ waitUntil: "domcontentloaded" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.play.state().steps > 0 && document.querySelector("#keyboard .key"), { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 300));
      const snap = () => q.evaluate(() => {
        const s = window.__pfTest.play.state();
        const sheet = document.getElementById("play-sheet");
        return { playing: s.playing, beat: s.beat, step: s.step, next: s.next, lit: s.lit,
          domLit: document.querySelectorAll("#keyboard .key.next").length,
          sheetOpen: !sheet.hidden, toggle: (document.getElementById("play-toggle").textContent || "").trim() };
      });
      const out = { load: await snap() };
      await openPlaySheet(q, "menu");
      out.menu = await snap();
      await openPlaySheet(q, "display");
      out.display = await snap();
      const sliders = () => q.evaluate(() => {
        const g = (id) => { const e = document.getElementById(id); return e && { min: e.min, max: e.max, step: e.step, value: e.value, label: (document.querySelector('label[for="' + id + '"]') || {}).textContent }; };
        const s = window.__pfTest.play.state();
        return { highway: g("play-highway-len"), lead: g("play-lead-in"),
          highwayOut: document.getElementById("play-highway-len-out").textContent.trim(),
          leadOut: document.getElementById("play-lead-in-out").textContent.trim(),
          beat: s.beat, step: s.step, toggle: document.getElementById("play-toggle").textContent.trim(),
          saved: JSON.parse(localStorage.getItem("aplus.highway.v1") || "null"),
          inPanel: !!document.querySelector("#play-panel-display #play-highway-len") && !!document.querySelector("#play-panel-display #play-lead-in"),
          order: [...document.querySelectorAll("#play-panel-display input[type=range], #play-display-reset-all")].map((e) => e.id) };
      });
      const setSlider = (id, v) => q.evaluate((id, v) => { const e = document.getElementById(id); e.value = String(v); e.dispatchEvent(new Event("input", { bubbles: true })); }, id, v);
      out.defaults = await sliders();
      // Beats-mode checks below run after switching the unit to Beats.
      await q.evaluate(() => { const u = document.querySelector('#play-unit input[value="beats"]'); u.checked = true; u.dispatchEvent(new Event("change", { bubbles: true })); });
      out.beatsMode = await sliders();
      await setSlider("play-highway-len", 9);
      await setSlider("play-lead-in", 2);
      out.changed = await sliders();
      await setSlider("play-lead-in", 0);
      out.leadZero = await sliders();
      await setSlider("play-lead-in", 8);
      out.leadEight = await sliders();
      await q.reload({ waitUntil: "domcontentloaded" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.play.state().steps > 0, { timeout: 10000 });
      await openPlaySheet(q, "display");
      out.reloaded = await sliders();
      out.reloadedSnap = await snap();
      // Corrupt stored values are clamped.
      await q.evaluate(() => localStorage.setItem("aplus.highway.v1", JSON.stringify({ highway: 40, leadIn: -4 })));
      await q.reload({ waitUntil: "domcontentloaded" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.play.state().steps > 0, { timeout: 10000 });
      await openPlaySheet(q, "display");
      out.clamped = await sliders();
      await q.evaluate(() => document.getElementById("play-display-reset-all").click());
      out.reset = await sliders();
      // Start the song: cue key lights while playing.
      await q.evaluate(() => document.getElementById("play-toggle").click());
      await q.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.beat >= 0; }, { timeout: 10000 });
      await new Promise((r) => setTimeout(r, 100));
      out.playing = await snap();
      await q.click("#play-pause");
      await q.waitForFunction(() => !window.__pfTest.play.state().playing, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 100));
      out.paused = await snap();
      // Resume mid-song, then open the menu through the pause button.
      await q.evaluate(() => document.getElementById("play-toggle").click());
      await q.waitForFunction(() => window.__pfTest.play.state().playing, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 150));
      out.resumed = await snap();
      // Lead-in change mid-song (paused) must not move the song back to the start.
      await q.click("#play-pause");
      await q.waitForFunction(() => !window.__pfTest.play.state().playing, { timeout: 8000 });
      await openPlaySheet(q, "display");
      const midBefore = await sliders();
      await setSlider("play-lead-in", 3);
      const midAfter = await sliders();
      out.midSong = { before: midBefore.beat, after: midAfter.beat, toggleBefore: midBefore.toggle, toggleAfter: midAfter.toggle };
      await q.evaluate(() => document.getElementById("play-display-reset-all").click());
      await q.close();
      return out;
    })();
    const noCue = (s) => s.playing === false && s.lit.length === 0 && s.domLit === 0;
    check("play: no key is pre-lit on load or in menus; Play lights the next key; pause clears it",
      noCue(cueIdle.load) && noCue(cueIdle.menu) && noCue(cueIdle.display) && noCue(cueIdle.reloadedSnap)
        && cueIdle.playing.playing === true && cueIdle.playing.lit.length > 0 && cueIdle.playing.domLit === cueIdle.playing.lit.length
        && JSON.stringify(cueIdle.playing.lit) === JSON.stringify(cueIdle.playing.next)
        && noCue(cueIdle.paused) && cueIdle.paused.sheetOpen === true
        && cueIdle.resumed.playing === true && cueIdle.resumed.lit.length > 0,
      JSON.stringify({ load: cueIdle.load, menu: cueIdle.menu, display: cueIdle.display, playing: cueIdle.playing, paused: cueIdle.paused, resumed: cueIdle.resumed }));
    const D = cueIdle.defaults, C = cueIdle.changed;
    check("play: Display defaults to Measures with Highway Horizon and Lead-in Length at 1 measure; Beats mode uses 2–16 and 1–16",
      D.inPanel && D.highway.min === "1" && D.highway.max === "4" && D.highway.step === "1" && D.highway.value === "1" && D.highway.label.trim() === "Highway Horizon"
        && D.lead.min === "1" && D.lead.max === "4" && D.lead.step === "1" && D.lead.value === "1" && D.lead.label.trim() === "Lead-in Length"
        && D.highwayOut === "1 measure" && D.leadOut === "1 measure" && D.beat === -4
        && cueIdle.beatsMode.highway.min === "2" && cueIdle.beatsMode.highway.max === "16" && cueIdle.beatsMode.lead.min === "1" && cueIdle.beatsMode.lead.max === "16"
        && D.order.indexOf("play-highway-len") > D.order.indexOf("play-bright") && D.order[D.order.length - 1] === "play-display-reset-all",
      JSON.stringify(D));
    check("play: Highway and Lead-in changes update outputs and save; Lead-in at the start moves the start beat without enabling Resume",
      C.highway.value === "9" && C.highwayOut === "9 beats" && C.lead.value === "2" && C.leadOut === "2 beats"
        && C.saved && C.saved.horizon === 9 && C.saved.leadIn === 2 && C.saved.unit === "beats" && C.beat === -2 && C.toggle === "Play"
        && cueIdle.leadZero.beat === -1 && cueIdle.leadZero.toggle === "Play" && cueIdle.leadZero.leadOut === "1 beat"
        && cueIdle.leadEight.beat === -8 && cueIdle.leadEight.toggle === "Play",
      JSON.stringify({ C, zero: cueIdle.leadZero, eight: cueIdle.leadEight }));
    check("play: Highway and Lead-in persist across reload and stored values are clamped",
      cueIdle.reloaded.highway.value === "9" && cueIdle.reloaded.lead.value === "8" && cueIdle.reloaded.beat === -8
        && cueIdle.reloaded.highwayOut === "9 beats" && cueIdle.reloaded.leadOut === "8 beats" && cueIdle.reloaded.toggle === "Play"
        && cueIdle.clamped.highway.value === "16" && cueIdle.clamped.lead.value === "1",
      JSON.stringify({ reloaded: cueIdle.reloaded, clamped: cueIdle.clamped }));
    check("play: Reset All restores Measures with Highway Horizon and Lead-in Length at 1 measure",
      cueIdle.reset.highway.value === "1" && cueIdle.reset.lead.value === "1"
        && cueIdle.reset.highwayOut === "1 measure" && cueIdle.reset.leadOut === "1 measure"
        && cueIdle.reset.saved && cueIdle.reset.saved.horizon === 1 && cueIdle.reset.saved.leadIn === 1 && cueIdle.reset.saved.unit === "measures" && cueIdle.reset.beat === -4,
      JSON.stringify(cueIdle.reset));
    check("play: changing Lead-in while paused mid-song keeps the song position and Resume",
      cueIdle.midSong.before === cueIdle.midSong.after && cueIdle.midSong.toggleBefore === "Resume" && cueIdle.midSong.toggleAfter === "Resume",
      JSON.stringify(cueIdle.midSong));

    // Beats | Measures toggle on the Display menu.
    const units = await (async () => {
      const q = await browser.newPage();
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      const boot = async () => { await q.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.play.state().steps > 0, { timeout: 10000 }); };
      await q.goto(URL, { waitUntil: "domcontentloaded", timeout: 15000 });
      await q.evaluate(() => localStorage.removeItem("aplus.highway.v1"));
      await q.reload({ waitUntil: "domcontentloaded" });
      await boot();
      await openPlaySheet(q, "display");
      const snap = () => q.evaluate(() => {
        const g = (id) => { const e = document.getElementById(id); return { min: e.min, max: e.max, value: e.value }; };
        const s = window.__pfTest.play.state();
        const unit = document.querySelector('#play-unit input[name="play-unit"]:checked');
        const outClip = ["play-highway-len-out", "play-lead-in-out"].map((id) => { const e = document.getElementById(id); return e.scrollWidth > e.clientWidth + 1; });
        return { unit: unit ? unit.value : null, highway: g("play-highway-len"), lead: g("play-lead-in"),
          highwayOut: document.getElementById("play-highway-len-out").textContent.trim(),
          leadOut: document.getElementById("play-lead-in-out").textContent.trim(),
          song: s.song, beat: s.beat, step: s.step, playing: s.playing, toggle: document.getElementById("play-toggle").textContent.trim(),
          saved: JSON.parse(localStorage.getItem("aplus.highway.v1") || "null"), outClip,
          unitAbove: !!(document.getElementById("play-unit").compareDocumentPosition(document.getElementById("play-highway-len")) & Node.DOCUMENT_POSITION_FOLLOWING),
          unitBelowColor: !!(document.getElementById("play-bright").compareDocumentPosition(document.getElementById("play-unit")) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      const setSlider = (id, v) => q.evaluate((id, v) => { const e = document.getElementById(id); e.value = String(v); e.dispatchEvent(new Event("input", { bubbles: true })); }, id, v);
      const setUnit = (u) => q.evaluate((u) => { const e = document.querySelector('#play-unit input[value="' + u + '"]'); e.checked = true; e.dispatchEvent(new Event("change", { bubbles: true })); }, u);
      const song = async (id) => {
        await q.evaluate((id) => { const opt = document.querySelector('#play-song [role="option"][data-value="' + id + '"]'); if (opt) opt.click(); }, id);
        await q.waitForFunction((id) => window.__pfTest.play.state().song === id && window.__pfTest.play.state().steps > 0, { timeout: 8000 }, id);
        await openPlaySheet(q, "display");
        await new Promise((r) => setTimeout(r, 100));
      };
      const out = {};
      await song("mary-had-a-little-lamb");
      out.defaults = await snap();
      // Beats -> Measures in 4/4: 5 beats -> round(5/4) = 1 measure; lead-in 5 -> 1 measure.
      await setUnit("beats");
      await setSlider("play-highway-len", 5);
      await setSlider("play-lead-in", 5);
      out.fiveBeats = await snap();
      await setUnit("measures");
      out.toMeasures44 = await snap();
      await setSlider("play-highway-len", 2);
      await setSlider("play-lead-in", 2);
      out.twoMeasures = await snap();
      await setSlider("play-lead-in", 0);
      out.zeroMeasures = await snap();
      await setSlider("play-lead-in", 1);
      await q.reload({ waitUntil: "domcontentloaded" });
      await boot();
      await openPlaySheet(q, "display");
      out.reloadedMeasures = await snap();
      // 6/8 song: a measure is 3 beats.
      await song("row-your-boat");
      out.measures68 = await snap();
      await setUnit("beats");
      out.backToBeats68 = await snap();
      await song("mary-had-a-little-lamb");
      out.beats44 = await snap();
      // Backwards compatibility: old { highway, leadIn } without unit means beats.
      await q.evaluate(() => localStorage.setItem("aplus.highway.v1", JSON.stringify({ highway: 7, leadIn: 3 })));
      await q.reload({ waitUntil: "domcontentloaded" });
      await boot();
      await openPlaySheet(q, "display");
      out.legacy = await snap();
      // Measures -> Beats conversion in 4/4: 2 measures -> 8 beats.
      await setUnit("measures");
      await setSlider("play-highway-len", 2);
      await setSlider("play-lead-in", 1);
      out.measuresBeforeBack = await snap();
      await setUnit("beats");
      out.measuresToBeats44 = await snap();
      // Reset All from Measures restores Beats 5/5.
      await setUnit("measures");
      await q.evaluate(() => document.getElementById("play-display-reset-all").click());
      out.reset = await snap();
      // Paused mid-song: switching units leaves the position and Resume alone.
      await q.evaluate(() => document.getElementById("play-toggle").click());
      await q.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.beat >= 0; }, { timeout: 10000 });
      await q.click("#play-pause");
      await q.waitForFunction(() => !window.__pfTest.play.state().playing, { timeout: 8000 });
      await openPlaySheet(q, "display");
      const midBefore = await snap();
      await setUnit("measures");
      const midAfter = await snap();
      await setSlider("play-lead-in", 3);
      const midLead = await snap();
      out.midSong = { before: midBefore.beat, after: midAfter.beat, lead: midLead.beat, t0: midBefore.toggle, t1: midAfter.toggle, t2: midLead.toggle };
      await q.close();
      return out;
    })();
    const U = units;
    check("play: Display has a Beats | Measures toggle between Color and Highway Horizon, defaulting to Measures",
      U.defaults.unit === "measures" && U.defaults.unitAbove && U.defaults.unitBelowColor
        && U.defaults.highway.value === "1" && U.defaults.lead.value === "1"
        && U.defaults.highwayOut === "1 measure" && U.defaults.leadOut === "1 measure" && U.defaults.beat === -4
        && U.fiveBeats.unit === "beats" && U.fiveBeats.highway.value === "5" && U.fiveBeats.lead.value === "5" && U.fiveBeats.beat === -5,
      JSON.stringify(U.defaults));
    check("play: Measures mode uses ranges 1–4 and 0–4, shows measures, and converts beats with the song's beats per bar (4/4)",
      U.toMeasures44.unit === "measures" && U.toMeasures44.highway.min === "1" && U.toMeasures44.highway.max === "4"
        && U.toMeasures44.lead.min === "1" && U.toMeasures44.lead.max === "4"
        && U.toMeasures44.highway.value === "1" && U.toMeasures44.highwayOut === "1 measure"
        && U.toMeasures44.lead.value === "1" && U.toMeasures44.leadOut === "1 measure"
        && U.toMeasures44.beat === -4 && U.toMeasures44.toggle === "Play"
        && U.toMeasures44.saved && U.toMeasures44.saved.unit === "measures"
        && U.twoMeasures.highwayOut === "2 measures" && U.twoMeasures.leadOut === "2 measures" && U.twoMeasures.beat === -8
        && U.twoMeasures.toggle === "Play" && U.twoMeasures.outClip.every((c) => c === false)
        && U.zeroMeasures.leadOut === "1 measure" && U.zeroMeasures.beat === -4 && U.zeroMeasures.toggle === "Play",
      JSON.stringify({ to: U.toMeasures44, two: U.twoMeasures, zero: U.zeroMeasures }));
    check("play: Measures mode persists across reload, and a 6/8 song counts 3 beats per measure",
      U.reloadedMeasures.unit === "measures" && U.reloadedMeasures.highway.value === "2" && U.reloadedMeasures.lead.value === "1"
        && U.reloadedMeasures.highwayOut === "2 measures" && U.reloadedMeasures.beat === -4 && U.reloadedMeasures.toggle === "Play"
        && U.measures68.song === "row-your-boat" && U.measures68.unit === "measures" && U.measures68.beat === -3 && U.measures68.toggle === "Play",
      JSON.stringify({ reloaded: U.reloadedMeasures, six: U.measures68 }));
    check("play: switching back to Beats converts measures to beats and restores ranges 2–16 and 0–16",
      U.backToBeats68.unit === "beats" && U.backToBeats68.highway.min === "2" && U.backToBeats68.highway.max === "16"
        && U.backToBeats68.lead.min === "1" && U.backToBeats68.lead.max === "16"
        && U.backToBeats68.highway.value === "6" && U.backToBeats68.highwayOut === "6 beats"
        && U.backToBeats68.lead.value === "3" && U.backToBeats68.leadOut === "3 beats" && U.backToBeats68.beat === -3
        && U.measuresBeforeBack.lead.value === "1" && U.measuresToBeats44.unit === "beats"
        && U.measuresToBeats44.highway.value === "8" && U.measuresToBeats44.lead.value === "4" && U.measuresToBeats44.beat === -4
        && U.measuresToBeats44.toggle === "Play",
      JSON.stringify({ back68: U.backToBeats68, beats44: U.beats44, before: U.measuresBeforeBack, back44: U.measuresToBeats44 }));
    check("play: old saved highway settings without a unit load as Beats, and Reset All restores Measures with 2/2",
      U.legacy.unit === "beats" && U.legacy.highway.value === "7" && U.legacy.lead.value === "3" && U.legacy.beat === -3
        && U.reset.unit === "measures" && U.reset.highway.value === "1" && U.reset.lead.value === "1"
        && U.reset.highwayOut === "1 measure" && U.reset.leadOut === "1 measure" && U.reset.beat === -4
        && U.reset.saved && U.reset.saved.unit === "measures" && U.reset.saved.horizon === 1 && U.reset.saved.leadIn === 1,
      JSON.stringify({ legacy: U.legacy, reset: U.reset }));
    check("play: switching units or Lead-in while paused mid-song keeps the position and Resume",
      U.midSong.before === U.midSong.after && U.midSong.after === U.midSong.lead
        && U.midSong.t0 === "Resume" && U.midSong.t1 === "Resume" && U.midSong.t2 === "Resume",
      JSON.stringify(U.midSong));

    // ---- Songs | Beats ----
    await showPlaySheetTab("music");
    const beatTable = await p.evaluate(() => {
      const b = window.__pfTest.play.beats, t = b.table(), lim = b.limits();
      const voices = ["kick", "snare", "hat", "rim"];
      return {
        ids: t.map((x) => x.id), names: t.map((x) => x.name), bpms: t.map((x) => x.bpm),
        bars: t.map((x) => x.bar), subs: t.map((x) => x.sub), lim,
        lensOk: t.every((x) => Object.keys(x.pat).every((v) => voices.includes(v) && x.pat[v].length === x.bar * x.sub && /^[.xXo]+$/.test(x.pat[v]))),
        hitsOk: t.every((x) => Array.from({ length: x.bar * x.sub }, (_, i) => b.hits(x.id, i).length).some((n) => n > 0) && b.hits(x.id, 0).length > 0),
        wrap: t.every((x) => JSON.stringify(b.hits(x.id, 0)) === JSON.stringify(b.hits(x.id, x.bar * x.sub))),
        clickDown: b.hits("click", 0), clickBeat: b.hits("click", 1),
        spb: t.map((x) => b.stepsPerBar(x.id)),
        barSecs: t.map((x) => +(b.stepSeconds(x.id, x.bpm) * b.stepsPerBar(x.id)).toFixed(6)),
        wantBarSecs: t.map((x) => +(x.bar * 60 / x.bpm).toFixed(6)),
        clamp: [b.clamp(10), b.clamp(999), b.clamp("abc"), b.clamp(100.4), b.clamp(40), b.clamp(200)],
        rockStep: b.stepSeconds("rock", 100), swingStep: b.stepSeconds("swing", 110), waltzStep: b.stepSeconds("waltz", 90)
      };
    });
    check("play: Beats table has Rock/Waltz/Swing/Bossa Nova/Hip-Hop/Click with their default BPMs and well-formed patterns",
      beatTable.ids.join() === "rock,waltz,swing,bossa,hiphop,click"
        && beatTable.names.join() === "Rock,Waltz,Swing,Bossa Nova,Hip-Hop,Click"
        && beatTable.bpms.join() === "100,90,110,120,90,100"
        && beatTable.bars.join() === "4,3,4,4,4,4" && beatTable.subs.join() === "4,2,3,4,4,1"
        && beatTable.lensOk && beatTable.hitsOk && beatTable.wrap
        && beatTable.clickDown.length === 1 && beatTable.clickDown[0].voice === "rim" && beatTable.clickDown[0].accent === true
        && beatTable.clickBeat.length === 1 && beatTable.clickBeat[0].accent === false,
      JSON.stringify(beatTable));
    check("play: beat step math (steps per bar, seconds per step, bar length) and BPM clamp 40-200",
      beatTable.spb.join() === "16,6,12,16,16,4"
        && beatTable.barSecs.join() === beatTable.wantBarSecs.join()
        && Math.abs(beatTable.rockStep - 0.15) < 1e-9 && Math.abs(beatTable.swingStep - 60 / 110 / 3) < 1e-9 && Math.abs(beatTable.waltzStep - 60 / 90 / 2) < 1e-9
        && beatTable.lim.min === 40 && beatTable.lim.max === 200
        && beatTable.clamp.join() === "40,200,100,100,40,200",
      JSON.stringify({ spb: beatTable.spb, barSecs: beatTable.barSecs, clamp: beatTable.clamp, lim: beatTable.lim }));
    const beatSched = await p.evaluate(() => {
      const b = window.__pfTest.play.beats;
      const steady = b.simulate("rock", 6, () => 100);
      const live = b.simulate("rock", 6, (t) => (t < 2 ? 100 : 200));
      const gaps = (a) => a.slice(1).map((x, i) => +(x.time - a[i].time).toFixed(6));
      const seq = (a) => a.every((x, i) => x.step === i % 16);
      const gl = gaps(live), at = live.findIndex((x) => x.time > 2.0);
      return {
        n: steady.length, steadyGaps: [...new Set(gaps(steady))], seq: seq(steady), liveSeq: seq(live),
        liveGaps: [...new Set(gl)], mono: gl.every((g) => g > 0),
        before: gl.slice(0, Math.max(0, at - 6)).every((g) => g === 0.15), after: gl.slice(at + 2).every((g) => g === 0.075),
        // no gap longer than the slower tempo's step, so a tempo change never stalls or jumps the timeline
        maxGap: Math.max(...gl), firstTime: steady[0].time
      };
    });
    check("play: beat scheduler keeps step order and an even grid, and a live tempo change speeds up from the next step with no gap",
      beatSched.seq && beatSched.liveSeq && beatSched.steadyGaps.join() === "0.15" && Math.abs(beatSched.n - 40) <= 1
        && beatSched.mono && beatSched.before && beatSched.after && beatSched.maxGap <= 0.15 + 1e-9 && beatSched.firstTime === 0,
      JSON.stringify(beatSched));
    const beatLevels = await p.evaluate(async () => {
      const b = window.__pfTest.play.beats, out = {};
      for (const prof of ["full-range", "small-speaker"]) {
        const chord = await b.render("rock", 0, [60, 64, 67], 100, prof);
        const mix = await b.render("rock", 4, [60, 64, 67, 72], 100, prof);
        out[prof] = { chord: chord.peak, mix: mix.peak, beats: {} };
        for (const t of b.table()) { const r = await b.render(t.id, 4, null, null, prof); out[prof].beats[t.id] = { peak: r.peak, rms: r.rms }; }
      }
      return out;
    });
    const levelsOk = Object.values(beatLevels).every((r) => r.mix < 0.9 && Object.values(r.beats).every((x) => x.peak > 0.03 && x.peak < 0.9 && x.rms > 0.001 && x.peak <= r.chord * 1.25));
    check("play: every beat is audible, stays well below clipping alone and over a piano chord, and is no louder than a chord",
      levelsOk, JSON.stringify(beatLevels));
    const beatUi = await p.evaluate(async () => {
      const $ = (id) => document.getElementById(id);
      const vis = (el) => !!el && !el.hidden && !el.closest("[hidden]") && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0;
      const r = (el) => el.getBoundingClientRect();
      const t = window.__pfTest.play.beats, tempo = $("play-tempo");
      // Songs and Jam on the main menu open the same panel, in Songs or Beats mode.
      const click = (v) => { if (!$("play-menu-back").hidden) $("play-menu-back").click(); $("play-menu-" + v).click(); };
      const where = () => window.__pfTest.play.state().sheetTab + "|" + $("play-panel-title").textContent.trim() + "|" + t.state().mode;
      const top = () => r(document.querySelector(".play-sheet-chrome")).bottom;
      const out = {};
      out.songs = { where: where(), song: vis($("play-song")), beat: vis($("play-beat")), challenge: vis($("play-challenge")),
        tempo: [tempo.min, tempo.max, tempo.step, tempo.value, $("play-tempo-out").textContent.trim()].join("|"), saved: localStorage.getItem("aplus.beats.v1"),
        order: top() <= r($("play-song")).top + 1 && r($("play-song")).bottom <= r($("play-challenge")).top + 1 && r($("play-challenge")).bottom <= r($("play-tempo").parentElement).top + 1 && r($("play-tempo").parentElement).bottom <= r($("play-toggle")).top + 1 };
      click("beats");
      const list = $("play-beat"), opts = [...list.querySelectorAll('[role="option"]')];
      out.beats = { where: where(), song: vis($("play-song")), beat: vis(list), challenge: vis($("play-challenge")), wait: vis($("play-wait-row")),
        role: list.getAttribute("role"), label: list.getAttribute("aria-label"), tab: list.tabIndex, opts: opts.map((o) => o.textContent).join(" / "),
        selected: opts.filter((o) => o.getAttribute("aria-selected") === "true").map((o) => o.getAttribute("data-value")).join(),
        tempo: [tempo.min, tempo.max, tempo.step, tempo.value, $("play-tempo-out").textContent.trim(), tempo.getAttribute("aria-valuetext")].join("|"),
        restart: vis($("play-restart")), toggle: $("play-toggle").textContent.trim(),
        order: top() <= r(list).top + 1 && r(list).bottom <= r($("play-tempo").parentElement).top + 1 && r($("play-tempo").parentElement).bottom <= r($("play-toggle")).top + 1,
        saved: localStorage.getItem("aplus.beats.v1") };
      // pick Waltz (default 90), set 123 BPM, move to Rock and back: BPM is remembered per beat
      list.querySelector('[data-value="waltz"]').click();
      out.waltz = { tempo: tempo.value + "|" + $("play-tempo-out").textContent.trim(), selected: list.querySelector('[aria-selected="true"]').getAttribute("data-value") };
      tempo.value = 123; tempo.dispatchEvent(new Event("input", { bubbles: true })); tempo.dispatchEvent(new Event("change", { bubbles: true }));
      out.waltz.set = tempo.value + "|" + $("play-tempo-out").textContent.trim() + "|" + tempo.getAttribute("aria-valuetext");
      tempo.value = 500; tempo.dispatchEvent(new Event("input", { bubbles: true }));
      out.waltz.clamped = tempo.value;
      tempo.value = 123; tempo.dispatchEvent(new Event("input", { bubbles: true }));
      list.querySelector('[data-value="rock"]').click();
      out.rock = tempo.value;
      list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      out.arrow = t.state().id;
      list.querySelector('[data-value="waltz"]').click();
      out.waltzBack = tempo.value;
      out.savedBeats = JSON.parse(localStorage.getItem("aplus.beats.v1"));
      // Play loops until Stop; the sheet stays open so tempo can change live
      const st0 = window.__pfTest.play.state();
      $("play-toggle").click();
      out.playing = { toggle: $("play-toggle").textContent.trim(), on: t.state().playing, sheet: window.__pfTest.play.state().sheetOpen, song: window.__pfTest.play.state().playing };
      tempo.value = 140; tempo.dispatchEvent(new Event("input", { bubbles: true }));
      out.playing.live = t.state().bpm;
      // page hidden stops the loop cleanly
      Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.hidden;
      out.afterHide = { on: t.state().playing, toggle: $("play-toggle").textContent.trim() };
      $("play-toggle").click(); out.restarted = t.state().playing;
      $("play-toggle").click(); out.stopped = { on: t.state().playing, toggle: $("play-toggle").textContent.trim() };
      $("play-toggle").click();
      click("songs");
      out.switchStops = t.state().playing;
      out.back = { where: where(), song: vis($("play-song")), beat: vis(list), challenge: vis($("play-challenge")), wait: vis($("play-wait-row")),
        tempo: [tempo.min, tempo.max, tempo.step, tempo.value, $("play-tempo-out").textContent.trim(), tempo.getAttribute("aria-valuetext")].join("|"),
        saved: JSON.parse(localStorage.getItem("aplus.beats.v1")).mode, songState: window.__pfTest.play.state().song === st0.song };
      return out;
    });
    check("play: Songs opens the music panel in Songs mode and keeps Challenge, Wait/Real Time and Tempo %",
      beatUi.songs.where === "songs|Songs|songs"
        && beatUi.songs.song && !beatUi.songs.beat && beatUi.songs.challenge && beatUi.songs.order
        && beatUi.songs.tempo === "50|150|5|100|100%",
      JSON.stringify(beatUi.songs));
    check("play: Jam opens the music panel in Beats mode with the six-beat listbox under the header, hides Challenge and Wait/Real Time, and Tempo becomes BPM 40-200",
      beatUi.beats.where === "beats|Jam|beats"
        && beatUi.beats.beat && !beatUi.beats.song && !beatUi.beats.challenge && !beatUi.beats.wait
        && beatUi.beats.role === "listbox" && beatUi.beats.label === "Beat." && beatUi.beats.tab === 0
        && beatUi.beats.opts === "Rock · 4/4 / Waltz · 3/4 / Swing · 4/4 shuffle / Bossa Nova · 4/4 / Hip-Hop · 4/4 / Click · 4/4"
        && beatUi.beats.selected === "rock" && beatUi.beats.order && !beatUi.beats.restart && beatUi.beats.toggle === "Play"
        && beatUi.beats.tempo === "40|200|1|100|100 BPM|100 beats per minute",
      JSON.stringify(beatUi.beats));
    check("play: choosing a beat starts at its default BPM, remembers the BPM you set per beat, clamps, and saves mode and beat",
      beatUi.waltz.tempo === "90|90 BPM" && beatUi.waltz.selected === "waltz" && beatUi.waltz.set === "123|123 BPM|123 beats per minute"
        && beatUi.waltz.clamped === "200" && beatUi.rock === "100" && beatUi.arrow === "waltz"
        && beatUi.waltzBack === "123"
        && beatUi.savedBeats.mode === "beats" && beatUi.savedBeats.id === "waltz" && beatUi.savedBeats.bpm.waltz === 123,
      JSON.stringify({ waltz: beatUi.waltz, rock: beatUi.rock, arrow: beatUi.arrow, back: beatUi.waltzBack, saved: beatUi.savedBeats }));
    check("play: Play loops a beat (button becomes Stop, sheet stays open, tempo changes live); hide, Stop, or going back to Songs stops it",
      beatUi.playing.toggle === "Stop" && beatUi.playing.on === true && beatUi.playing.sheet === true && beatUi.playing.song === false && beatUi.playing.live === 140
        && beatUi.afterHide.on === false && beatUi.afterHide.toggle === "Play" && beatUi.restarted === true
        && beatUi.stopped.on === false && beatUi.stopped.toggle === "Play" && beatUi.switchStops === false,
      JSON.stringify({ playing: beatUi.playing, afterHide: beatUi.afterHide, stopped: beatUi.stopped, switchStops: beatUi.switchStops }));
    check("play: back on Songs the song controls and Tempo % return unchanged, and the mode is saved",
      beatUi.back.where === "songs|Songs|songs" && beatUi.back.song && !beatUi.back.beat && beatUi.back.challenge && beatUi.back.wait
        && beatUi.back.tempo === "50|150|5|100|100%|" && beatUi.back.saved === "songs" && beatUi.back.songState,
      JSON.stringify(beatUi.back));
    await showPlaySheetTab("display");

    // Equivalence: data/sound.json and the engine match the pre-extraction snapshot.
    // Exact OfflineAudioContext hashes are not stable in Chrome (tiny float jitter),
    // so renders are compared on length plus peak/RMS within an inaudible tolerance.
    const golden = JSON.parse(fs.readFileSync(path.join(ROOT, "tests", "sound-golden.json"), "utf8"));
    const close = (a, b) => {
      const aa = Math.abs(a), bb = Math.abs(b);
      // 0.1% is under 0.01 dB, so inaudible; Chrome versions have differed from the snapshot by 0.04%.
      return Math.abs(a - b) <= 1e-6 || Math.abs(a - b) <= 1e-3 * Math.max(aa, bb, 1e-9);
    };
    const equiv = await p.evaluate(async (golden) => {
      const S = window.__pfTest.sound, B = window.__pfTest.play.beats;
      const voices = S.defaults().ids.slice();
      const profiles = ["full-range", "small-speaker"];
      const notes = [36, 48, 60, 72, 84];
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const out = {
        version: (S.data() || {}).version,
        fileVoices: Object.keys(((S.data() || {}).voices || {}).presets || {}),
        defaults: S.defaults(),
        voiceParams: {},
        mixMatch: true,
        voiceRenders: {},
        beatRenders: {},
        hitsMatch: true,
        limits: B.limits(),
        drums: { busGain: S.drums().busGain, levels: S.drums().levels, voices: S.drums().voices }
      };
      for (const id of voices) out.voiceParams[id] = S.voicePreset(id);
      out.voicesSame = same(out.voiceParams, golden.voices);
      out.profilesSame = same(S.profiles(), golden.profiles);
      out.beatsSame = same(B.table(), golden.beats);
      out.defaultsSame = same(out.defaults, golden.defaults);
      out.drumsSame = out.drums.busGain === golden.drums.busGain && same(out.drums.levels, golden.drums.levels) && same(out.drums.voices, golden.drums.voices);
      out.limitsSame = same(out.limits, golden.beatLimits);
      for (const pid of profiles) {
        for (const vid of voices) {
          for (const n of notes) {
            if (S.mixNorm(n, pid, vid) !== golden.mixes[pid][vid][n]) out.mixMatch = false;
          }
        }
      }
      const voiceCases = { C4: [[60], 100], C2: [[36], 100], C5: [[72], 127], chord: [[48, 52, 55, 60, 64, 67], 127] };
      for (const pid of profiles) {
        out.voiceRenders[pid] = {};
        for (const vid of voices) {
          for (const [k, [notes0, vel]] of Object.entries(voiceCases)) {
            const got = await S.renderVoice(vid, pid, notes0, vel, 1.2);
            const want = golden.voiceRenders[pid][vid][k];
            out.voiceRenders[pid][vid + ":" + k] = { peak: got.peak, rms: got.rms, n: got.n, wantPeak: want.peak, wantRms: want.rms, wantN: want.n };
          }
        }
        out.beatRenders[pid] = {};
        for (const b of B.table()) {
          const got = await B.render(b.id, 2, null, b.bpm, pid);
          const want = golden.beatRenders[pid][b.id];
          out.beatRenders[pid][b.id] = { peak: got.peak, rms: got.rms, n: got.n, wantPeak: want.peak, wantRms: want.rms, wantN: want.n };
        }
        const mix = await B.render("rock", 2, [60, 64, 67], 100, pid);
        const wantMix = golden.beatRenders[pid].rockPlusChord;
        out.beatRenders[pid].rockPlusChord = { peak: mix.peak, rms: mix.rms, n: mix.n, wantPeak: wantMix.peak, wantRms: wantMix.rms, wantN: wantMix.n };
      }
      for (const b of B.table()) {
        const n = B.stepsPerBar(b.id);
        const hits = Array.from({ length: n }, (_, i) => B.hits(b.id, i));
        if (!same(hits, golden.beatHits[b.id])) out.hitsMatch = false;
      }
      return out;
    }, golden);
    const renderClose = (bag) => Object.values(bag).every((row) => Object.values(row).every((v) => v.n === v.wantN && close(v.peak, v.wantPeak) && close(v.rms, v.wantRms)));
    check("play: sound.json is version 1 and loads the same voices, profiles, beats, drums, mix norms and step hits as before the extraction",
      equiv.version === 1 && equiv.defaultsSame && equiv.voicesSame && equiv.profilesSame && equiv.beatsSame
        && equiv.drumsSame && equiv.limitsSame && equiv.mixMatch && equiv.hitsMatch
        && equiv.fileVoices.join(",") === "soft-piano,electric-piano,organ",
      JSON.stringify({ version: equiv.version, defaults: equiv.defaultsSame, voices: equiv.voicesSame, profiles: equiv.profilesSame, beats: equiv.beatsSame, drums: equiv.drumsSame, limits: equiv.limitsSame, mix: equiv.mixMatch, hits: equiv.hitsMatch }));
    check("play: OfflineAudioContext renders of each voice and beat match pre-extraction peak, RMS and length (no audible change)",
      renderClose(equiv.voiceRenders) && renderClose(equiv.beatRenders),
      JSON.stringify({ voice: equiv.voiceRenders, beat: equiv.beatRenders }));

    check("play: Restart is hidden (not focusable) before a song is under way",
      overlayOpen.restartShown === false && overlayOpen.start === "Play", JSON.stringify({ restartShown: overlayOpen.restartShown, start: overlayOpen.start }));
    check("play: Wait choice is labelled Wait for me!",
      overlayOpen.waitLabel === "Wait for me!", overlayOpen.waitLabel);
    const waitMap = await p.evaluate(() => {
      const pick = (v) => { document.querySelector('#play-wait-row input[value="' + v + '"]').click(); return window.__pfTest.play.state().wait; };
      const row = document.getElementById("play-wait-row");
      return { group: row.getAttribute("role") + ":" + row.getAttribute("aria-label"),
        names: [...row.querySelectorAll("label")].map((l) => l.textContent.trim()).join(","),
        real: pick("real"), savedReal: localStorage.getItem("aplus.playwait.v1"), wait: pick("wait"), savedWait: localStorage.getItem("aplus.playwait.v1") };
    });
    check("play: Wait for me! / Real Time toggle sets wait mode on and off and saves the choice",
      waitMap.group === "radiogroup:Timing" && waitMap.names === "Wait for me!,Real Time" && waitMap.real === false && waitMap.wait === true
        && waitMap.savedReal === "real" && waitMap.savedWait === "wait",
      JSON.stringify(waitMap));
    await showPlaySheetTab("music");
    const tempoLabel = await p.evaluate(() => {
      const input = document.getElementById("play-tempo");
      const label = input.labels && input.labels[0];
      const out = document.getElementById("play-tempo-out");
      const lr = label ? label.getBoundingClientRect() : null, ir = input.getBoundingClientRect();
      const sr = document.getElementById("play-song").getBoundingClientRect();
      return { text: label ? label.textContent.trim() : null, forId: label ? label.htmlFor : null,
        visible: !!(lr && lr.width > 0 && lr.height > 0), sameRow: !!(lr && Math.abs((lr.top + lr.bottom) / 2 - (ir.top + ir.bottom) / 2) <= 2),
        before: !!(lr && lr.right <= ir.left), alignedLeft: !!(lr && Math.abs(lr.left - sr.left) <= 1),
        readout: out.textContent.trim() };
    });
    await showPlaySheetTab("display");
    await openDisplayTab(p, "keyboard");
    const keysRow = await p.evaluate(() => {
      const fs = document.getElementById("play-keys"), lg = fs.querySelector("legend");
      const labels = [...fs.querySelectorAll(".play-keys-modes label")], radios = [...fs.querySelectorAll('input[name="play-keys"]')];
      const lr = lg.getBoundingClientRect(), last = labels[labels.length - 1].getBoundingClientRect();
      const tr = document.querySelector(".play-sheet-chrome").getBoundingClientRect();
      const mid = (r) => (r.top + r.bottom) / 2;
      return { legend: lg.textContent.trim(), names: labels.map((l) => l.textContent.trim()), values: radios.map((r) => r.value),
        checked: radios.filter((r) => r.checked).map((r) => r.value), sameName: radios.every((r) => r.name === "play-keys"),
        leftAligned: Math.abs(lr.left - tr.left) <= 1 && Math.abs(labels[0].getBoundingClientRect().left - tr.left) <= 1,
        rightAligned: Math.abs(last.right - tr.right) <= 1,
        oneRow: labels.every((l) => Math.abs(mid(l.getBoundingClientRect()) - mid(last)) <= 1) && lr.bottom <= last.top };
    });
    const stepsRow = await p.evaluate(() => {
      const fs = document.getElementById("play-keys"), row = document.getElementById("play-range-steps");
      const modes = fs.querySelector(".play-keys-modes").getBoundingClientRect(), rr = row.getBoundingClientRect();
      const groups = [...row.querySelectorAll(".play-range-step")];
      const mid = (r) => (r.top + r.bottom) / 2;
      const btns = [...row.querySelectorAll("button")];
      return { inFieldset: row.parentElement === fs, below: rr.top >= modes.bottom - 1,
        groups: groups.length, order: [...row.children].flatMap((g) => [...g.children].map((e) => e.tagName === "SPAN" ? e.textContent.trim() : e.tagName === "OUTPUT" ? e.textContent.trim() : e.textContent.trim())).join(" "),
        oneRow: groups.length === 2 && Math.abs(mid(groups[0].getBoundingClientRect()) - mid(groups[1].getBoundingClientRect())) <= 1,
        sideBySide: groups.length === 2 && groups[0].getBoundingClientRect().right <= groups[1].getBoundingClientRect().left + 1,
        inside: rr.left >= fs.getBoundingClientRect().left - 1 && rr.right <= fs.getBoundingClientRect().right + 1,
        labels: btns.map((b) => b.getAttribute("aria-label")).join("|"),
        disabled: btns.map((b) => b.disabled ? 1 : 0).join(""),
        outs: [...row.querySelectorAll("output")].map((o) => o.textContent.trim()).join("/") };
    });
    check("play: Range choice is a labelled group of three options (Keys, Groups, Octaves) in one row under the label, aligned with the sheet, Octaves by default",
      keysRow.legend === "Range" && keysRow.values.join(",") === "keys,groups,octaves"
        && keysRow.names.join(",") === "Keys,Groups,Octaves" && keysRow.checked.join(",") === "octaves"
        && keysRow.sameName && keysRow.leftAligned && keysRow.rightAligned && keysRow.oneRow,
      JSON.stringify(keysRow));
    check("play: Range has Left and Right steppers side by side under the pills, labelled, showing 0 / 0 with both minus buttons disabled",
      stepsRow.inFieldset && stepsRow.below && stepsRow.groups === 2 && stepsRow.order === "Left − 0 + Right − 0 +"
        && stepsRow.oneRow && stepsRow.sideBySide && stepsRow.inside
        && stepsRow.labels === "Decrease left range|Increase left range|Decrease right range|Increase right range"
        && stepsRow.disabled === "1010" && stepsRow.outs === "0/0",
      JSON.stringify(stepsRow));
    await showPlaySheetTab("test");
    const fsState = () => p.evaluate(() => {
      const b = document.getElementById("play-fullscreen"), r = b.getBoundingClientRect();
      const row = b.closest(".play-sheet-chrome");
      const rr = row ? row.getBoundingClientRect() : null;
      const mid = (box) => (box.top + box.bottom) / 2;
      const kw = document.querySelector(".kb-wrap").getBoundingClientRect(), kb = document.getElementById("keyboard").getBoundingClientRect();
      return { shown: !b.hidden && r.width > 0, label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed"),
        fs: !!document.fullscreenElement,
        inChrome: !!row && Math.abs(mid(r) - mid(rr)) <= 2,
        rightAligned: !!(rr && Math.abs(r.right - rr.right) <= 2),
        tap: { w: Math.round(r.width), h: Math.round(r.height) },
        focusable: b.tabIndex === 0,
        edgeToEdge: kw.left === 0 && Math.abs(kw.right - innerWidth) <= 0.5, keysFull: kb.width >= kw.width - 8 && Math.abs((kb.left - kw.left) - (kw.right - kb.right)) <= 1 };
    });
    const fs0 = await fsState();
    await p.click("#play-fullscreen");
    await p.waitForFunction(() => !!document.fullscreenElement && document.getElementById("play-fullscreen").getAttribute("aria-pressed") === "true", { timeout: 4000 }).catch(() => {});
    const fs1 = await fsState();
    await p.click("#play-fullscreen");
    await p.waitForFunction(() => !document.fullscreenElement && document.getElementById("play-fullscreen").getAttribute("aria-pressed") === "false", { timeout: 4000 }).catch(() => {});
    const fs2 = await fsState();
    check("play: Full screen button sits at the end of the menu chrome, labelled, and toggles full screen on and off",
      fs0.shown && fs0.label === "Full screen" && fs0.pressed === "false" && !fs0.fs && fs0.inChrome && fs0.rightAligned && fs0.focusable
        && fs0.tap.w >= 32 && fs0.tap.h >= 32
        && fs1.fs && fs1.label === "Exit full screen" && fs1.pressed === "true" && fs1.keysFull
        && !fs2.fs && fs2.label === "Full screen" && fs2.pressed === "false",
      JSON.stringify({ fs0, fs1, fs2 }));
    check("play: the play area runs edge to edge and the keys fill its width (4px inset kept)", fs0.edgeToEdge && fs0.keysFull && fs2.edgeToEdge, JSON.stringify(fs0));
    const keysUnit = await p.evaluate(() => {
      const K = window.__pfTest.play.keysRange;
      const f = (lo, hi, m, l, r) => { const x = K(lo, hi, m, l, r); return x.low + "-" + x.high; };
      const all = (lo, hi) => ["keys", "groups", "octaves"].map((m) => f(lo, hi, m)).join(" ");
      return {
        maryRh: all(60, 67),        // C4-G4
        blackEnds: all(61, 66),     // C#4-F#4
        blackEnds2: all(63, 70),    // D#4-A#4
        twoKeys: all(64, 65),       // E4-F4
        wide: all(59, 72),          // B3-C5
        bassFull: all(48, 69),      // C3-A4
        edges: ["keys", "groups", "octaves"].map((m) => K(60, 67, m).edges).join(","),
        cOct: f(60, 60, "octaves") + " " + f(60, 72, "octaves") + " " + f(59, 73, "octaves"), // single C, exact C-C, past both Cs
        keysL: [1, 2, 3].map((n) => f(60, 67, "keys", n, 0)).join(" "),
        keysR: [1, 2, 3].map((n) => f(60, 67, "keys", 0, n)).join(" "),
        keysBlackL: f(64, 67, "keys", 1, 0) + " " + f(60, 65, "keys", 0, 1),
        groupsL: [1, 2, 3].map((n) => f(60, 67, "groups", n, 0)).join(" "),
        groupsR: [1, 2, 3].map((n) => f(60, 67, "groups", 0, n)).join(" "),
        octL: [1, 2].map((n) => f(60, 67, "octaves", n, 0)).join(" "),
        octR: [1, 2].map((n) => f(60, 67, "octaves", 0, n)).join(" "),
        both: f(60, 67, "keys", 2, 1) + " " + f(60, 67, "groups", 1, 2) + " " + f(60, 67, "octaves", 1, 1),
        bounds: f(0, 4, "keys", 3, 0) + " " + f(0, 4, "groups", 3, 0) + " " + f(0, 4, "octaves", 3, 0)
          + " " + f(108, 120, "octaves", 0, 3) + " " + f(113, 119, "groups", 0, 3) + " " + f(120, 127, "keys", 0, 3)
      };
    });
    check("play: Range bases at 0 / 0: Keys covers the notes' white keys, Groups takes whole C-E / F-B groups, Octaves runs C to C (both included, at least an octave)",
      keysUnit.maryRh === "60-67 60-71 60-72"
        && keysUnit.blackEnds === "60-67 60-71 60-72"
        && keysUnit.blackEnds2 === "62-71 60-71 60-72"
        && keysUnit.twoKeys === "64-65 60-71 60-72"
        && keysUnit.wide === "59-72 53-76 48-72"
        && keysUnit.bassFull === "48-69 48-71 48-72"
        && keysUnit.cOct === "60-72 60-72 48-84"
        && keysUnit.edges === "true,false,false",
      JSON.stringify(keysUnit));
    check("play: Range Left and Right increments step independently by white key, group, or octave, and stop at the keyboard ends",
      keysUnit.keysL === "59-67 57-67 55-67" && keysUnit.keysR === "60-69 60-71 60-72"
        && keysUnit.keysBlackL === "62-67 60-67"
        && keysUnit.groupsL === "53-71 48-71 41-71" && keysUnit.groupsR === "60-76 60-83 60-88"
        && keysUnit.octL === "48-72 36-72" && keysUnit.octR === "60-84 60-96"
        && keysUnit.both === "57-69 53-83 48-84"
        && keysUnit.bounds === "0-4 0-4 0-12 108-120 113-124 120-127",
      JSON.stringify(keysUnit));
    check("play: tempo slider has a visible Tempo label on its row, aligned with the sheet, and keeps the % readout",
      tempoLabel.text === "Tempo" && tempoLabel.forId === "play-tempo" && tempoLabel.visible && tempoLabel.sameRow
        && tempoLabel.before && tempoLabel.alignedLeft && /^\d+%$/.test(tempoLabel.readout),
      JSON.stringify(tempoLabel));
    check("play: status bar is hidden and the play area fills the screen down to the piano",
      overlayOpen.statusVisible === false && overlayOpen.wrap.top === 0
        && overlayOpen.keys.h > 80 && overlayOpen.keys.top > overlayOpen.highway.h * 0.4,
      JSON.stringify({ statusVisible: overlayOpen.statusVisible, wrap: overlayOpen.wrap, keys: overlayOpen.keys, highway: overlayOpen.highway }));
    await showPlaySheetTab("test");
    const keyboardTab = await sheetTabInfo();
    const keyboardMidi = await playAreaBox();
    check("play: Connection panel holds the connection status and a Connect control when needed",
      keyboardTab.selected === "test" && keyboardTab.panels.test === true && keyboardTab.midi === true
        && keyboardMidi.midiShown === true && keyboardMidi.midiText.length > 0
        && (keyboardMidi.needsConnect
          ? (keyboardMidi.midiConnectShown === true && keyboardMidi.midiConnectLabel === "Connect MIDI keyboard."
            && keyboardMidi.midiText === "No keyboard connected")
          : true),
      JSON.stringify({ keyboardTab, keyboardMidi }));
    await showPlaySheetTab("music");

    let st = await ps();
    const melody = [64, 62, 60, 62, 64, 64, 64, 62, 62, 62, 64, 67, 67, 64, 62, 60, 62, 64, 64, 64, 64, 62, 62, 64, 62, 60];
    check("play: Mary right-hand MIDI parses to the verified melody", st.song === "mary-had-a-little-lamb" &&
      JSON.stringify(st.stepNotes.flat()) === JSON.stringify(melody), JSON.stringify(st.stepNotes.flat()));
    check("play: before Play the song waits at the default lead-in (Reset All: 1 measure, 4 beats in 4/4)",
      !st.playing && st.beat === -4 && st.step === 0, "beat=" + st.beat + " drawn=" + st.drawn + " playing=" + st.playing);

    async function playKeyboardFit() {
      return p.evaluate(() => {
        const keys = [...document.querySelectorAll("#keyboard .key")];
        const notes = keys.map((k) => +k.dataset.note);
        const lo = Math.min(...notes), hi = Math.max(...notes);
        const hw = document.getElementById("highway").getBoundingClientRect();
        const scroll = document.getElementById("kb-scroll").getBoundingClientRect();
        const songNotes = [...new Set(window.__pfTest.play.state().stepNotes.flat())];
        const missing = songNotes.filter((n) => !notes.includes(n));
        const black = { 1: true, 3: true, 6: true, 8: true, 10: true };
        const cols = {};
        keys.forEach((k) => {
          const r = k.getBoundingClientRect();
          cols[+k.dataset.note] = { x: r.left - hw.left, w: r.width };
        });
        const lanesOnKeys = songNotes.every((n) => {
          const c = cols[n];
          return c && c.w > 0 && c.x >= -1 && c.x + c.w <= hw.width + 1;
        });
        return {
          song: window.__pfTest.play.state().song,
          rung: window.__pfTest.play.state().rung,
          lo, hi, count: keys.length, missing, lanesOnKeys,
          startWhite: !black[lo % 12], endWhite: !black[hi % 12],
          sameSlot: Math.abs(hw.left - scroll.left) < 1 && Math.abs(hw.width - scroll.width) < 1,
          rangeLow: window.__pfTest.play.state().rangeLow,
          rangeHigh: window.__pfTest.play.state().rangeHigh
        };
      });
    }
    function checkPlayRange(label, expectLo, expectHi, expectCount, info) {
      check(label,
        info.lo === expectLo && info.hi === expectHi && info.count === expectCount
          && info.rangeLow === expectLo && info.rangeHigh === expectHi
          && info.startWhite === true && info.endWhite === true
          && info.missing.length === 0 && info.lanesOnKeys === true && info.sameSlot === true
          && info.hi - info.lo >= 12,
        JSON.stringify(info));
    }
    // Mary RH is C4–G4 (span 7); the default Octaves choice runs C4 to C5.
    checkPlayRange("play: Mary right-hand keyboard matches the default Octaves range and lanes align",
      60, 72, 13, await playKeyboardFit());

    await p.evaluate(() => { const t = document.getElementById("play-tempo"); t.value = 150; t.dispatchEvent(new Event("input")); });
    const areaBeforeStart = await playAreaBox();
    await p.evaluate(() => document.getElementById("play-toggle").click());
    await p.waitForFunction(() => window.__pfTest.play.state().playing === true && window.__pfTest.play.state().beat >= 0, { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 300));
    const areaPlaying = await playAreaBox();
    check("play: menu is hidden while playing and the pause button is shown",
      areaPlaying.sheetOpen === false && areaPlaying.pauseShown === true
        && areaPlaying.pauseLabel === "Pause." && areaPlaying.playing === true,
      JSON.stringify(areaPlaying));
    check("play: header stays hidden and the play area size is unchanged after Start",
      areaPlaying.headerVisible === false && areaPlaying.scrollY === 0
        && samePlayArea(areaBeforeStart, areaPlaying)
        && areaPlaying.scrollHeight <= areaPlaying.innerHeight
        && areaPlaying.keysBottom <= areaPlaying.innerHeight,
      JSON.stringify({ before: areaBeforeStart, playing: areaPlaying }));
    st = await ps();
    check("play: wait mode holds at the first note", st.playing && st.step === 0 && st.beat === 0, "beat=" + st.beat + " step=" + st.step);
    const hit = await waitingNoteGeometry();
    check("play: waiting note lands at the top of the keyboard and the canvas backing matches its size",
      hitLineAtKeys(hit), JSON.stringify(hit));
    check("play: next key glows", JSON.stringify(st.lit) === "[64]", JSON.stringify(st.lit));
    await feed(65);
    st = await ps();
    check("play: wrong key does not advance", st.step === 0, "step=" + st.step);
    await feed(64);
    st = await ps();
    check("play: right key advances", st.step === 1 && JSON.stringify(st.next) === "[62]", "step=" + st.step + " next=" + JSON.stringify(st.next));
    await p.waitForFunction(() => window.__pfTest.play.state().beat >= 1, { timeout: 8000 });
    await p.evaluate(() => {
      const k = document.querySelector('#keyboard .key[data-note="62"]');
      k.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 7 }));
      k.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 7 }));
    });
    st = await ps();
    check("play: on-screen tap advances", st.step === 2, "step=" + st.step);
    await p.click("#play-pause");
    const areaPaused = await playAreaBox();
    check("play: pause returns to the main menu list",
      areaPaused.sheetOpen === true && areaPaused.pauseShown === false && areaPaused.playing === false
        && areaPaused.menuInHighway === true && areaPaused.keysAriaHidden !== "true"
        && areaPaused.menuOpen === true,
      JSON.stringify(areaPaused));
    const pausedPos = await ps();
    const menuKey = await p.evaluate(() => {
      const k = document.querySelector('#keyboard .key[data-note="64"]');
      if (!k) return { found: false };
      k.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 11 }));
      const on = !!window.__pfTest.getState().held["64"];
      k.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, pointerId: 11 }));
      return { found: true, on, off: !window.__pfTest.getState().held["64"] };
    });
    check("play: on-screen keyboard is playable while the menu is shown",
      menuKey.found === true && menuKey.on === true && menuKey.off === true,
      JSON.stringify(menuKey));
    await showPlaySheetTab("music");
    await p.evaluate(() => document.getElementById("play-toggle").click());
    await p.waitForFunction(() => window.__pfTest.play.state().playing === true, { timeout: 8000 });
    const resumed = await ps();
    check("play: Play after pause resumes from the same position",
      resumed.playing === true && resumed.step === pausedPos.step && resumed.step > 0
        && resumed.beat > 0 && Math.abs(resumed.beat - pausedPos.beat) < 1,
      JSON.stringify({ paused: pausedPos, resumed }));
    await p.evaluate(() => history.back());
    await p.waitForFunction(() => window.__pfTest.play.state().playing === false
      && window.__pfTest.play.state().sheetOpen === true, { timeout: 8000 });
    const afterBack = await ps();
    const afterBackArea = await playAreaBox();
    check("play: history back returns to the main menu list and keeps the song position",
      afterBack.playing === false && afterBack.step === resumed.step && afterBack.step > 0
        && afterBack.beat > 0 && Math.abs(afterBack.beat - resumed.beat) < 1
        && afterBackArea.sheetOpen === true && afterBackArea.menuInHighway === true
        && afterBackArea.menuOpen === true,
      JSON.stringify({ resumed, afterBack, area: afterBackArea }));
    check("play: header stays hidden and the play area size is unchanged after Pause",
      areaPaused.headerVisible === false && areaPaused.scrollY === 0
        && samePlayArea(areaPlaying, areaPaused)
        && areaPaused.soundInSheet === true && areaPaused.testSwitch === true
        && areaPaused.scrollHeight <= areaPaused.innerHeight
        && areaPaused.keysBottom <= areaPaused.innerHeight,
      JSON.stringify({ playing: areaPlaying, paused: areaPaused }));
    await showPlaySheetTab("music");
    await p.select("#play-rung", "full");
    await p.waitForFunction(() => window.__pfTest.play.state().rung === "full", { timeout: 8000 });
    st = await ps();
    check("play: both-hands rung waits for the whole chord", JSON.stringify(st.stepNotes[0]) === "[48,52,55,64]" && !st.playing,
      JSON.stringify(st.stepNotes[0]));
    // Mary full/roots are already C3–G4, more than an octave, snapped to white keys.
    checkPlayRange("play: Mary full keyboard matches the song range and lanes align",
      48, 72, 25, await playKeyboardFit());

    await selectPlaySong("over-in-the-meadow");
    await p.waitForFunction(() => window.__pfTest.play.state().song === "over-in-the-meadow" &&
      window.__pfTest.play.state().rung === "rh" && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    await p.waitForFunction(() => {
      const notes = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
      return notes.length > 0 && Math.min(...notes) === 60 && Math.max(...notes) === 72;
    }, { timeout: 8000 });
    // Meadow RH is B3–B4; the default Octaves choice runs C4 to C5.
    checkPlayRange("play: Meadow right-hand keyboard matches the default Octaves range and lanes align",
      60, 72, 13, await playKeyboardFit());
    await p.select("#play-rung", "full");
    await p.waitForFunction(() => window.__pfTest.play.state().rung === "full" &&
      window.__pfTest.play.state().song === "over-in-the-meadow", { timeout: 8000 });
    await p.waitForFunction(() => {
      const notes = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
      return notes.length > 0 && Math.min(...notes) === 48 && Math.max(...notes) === 72;
    }, { timeout: 8000 });
    // Meadow full/roots are C3–A4; the default Octaves choice runs C3 to C5.
    checkPlayRange("play: Meadow full keyboard matches the default Octaves range and lanes align",
      48, 72, 25, await playKeyboardFit());

    for (const [w, h] of [[915, 412], [412, 915]]) {
      await p.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await new Promise((r) => setTimeout(r, 300));
      const lay = await p.evaluate(() => {
        const hw = document.getElementById("highway").getBoundingClientRect();
        const kb = document.getElementById("kb-scroll").getBoundingClientRect();
        return { hwH: Math.round(hw.height), kbH: Math.round(kb.height), above: hw.bottom <= kb.top + 1,
          fits: document.documentElement.scrollWidth <= innerWidth && kb.bottom <= innerHeight + 1 };
      });
      check("play: highway above the keys and fits at " + w + "x" + h, lay.hwH >= 50 && lay.kbH >= 60 && lay.above && lay.fits, JSON.stringify(lay));
    }
    async function playViewportChrome() {
      return p.evaluate(() => {
        const top = document.querySelector(".top");
        const tr = top.getBoundingClientRect();
        const keys = document.getElementById("kb-scroll").getBoundingClientRect();
        const wrap = document.querySelector(".kb-wrap").getBoundingClientRect();
        const se = document.scrollingElement || document.documentElement;
        return {
          headerVisible: tr.height > 0 && getComputedStyle(top).display !== "none",
          headerTop: Math.round(tr.top),
          wrapTop: Math.round(wrap.top),
          wrapBottom: Math.round(wrap.bottom),
          wrapH: Math.round(wrap.height),
          keysBottom: Math.round(keys.bottom),
          keysH: Math.round(keys.height),
          scrollY: Math.round(window.scrollY || window.pageYOffset || 0),
          scrollHeight: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight, se.scrollHeight),
          innerHeight: window.innerHeight,
          playing: window.__pfTest.play.state().playing,
          sheetOpen: !document.getElementById("play-sheet").hidden,
          padTop: parseFloat(getComputedStyle(document.body).paddingTop) || 0,
          padBottom: parseFloat(getComputedStyle(document.body).paddingBottom) || 0
        };
      });
    }
    for (const [name, w, h] of [
      ["390x844", 390, 844],
      ["390x664", 390, 664],
      ["360x640", 360, 640],
      ["412x780", 412, 780],
      ["915x412", 915, 412],
      ["740x360", 740, 360]
    ]) {
      await p.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await new Promise((r) => setTimeout(r, 300));
      if (await p.evaluate(() => window.__pfTest.play.state().playing)) await p.click("#play-pause");
      await p.waitForFunction(() => !window.__pfTest.play.state().playing && !document.getElementById("play-sheet").hidden, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 80));
      const openFit = await playViewportChrome();
      check("play: header is hidden and the page fits the viewport at " + name + " with the sheet open",
        openFit.headerVisible === false && openFit.scrollY === 0
          && openFit.scrollHeight <= openFit.innerHeight
          && openFit.keysBottom <= openFit.innerHeight
          && openFit.playing === false && openFit.sheetOpen === true
          && openFit.wrapTop <= openFit.padTop + 1
          && openFit.wrapBottom >= openFit.innerHeight - openFit.padBottom - 1,
        JSON.stringify(openFit));
      if (name === "390x844" || name === "740x360") {
        await showPlaySheetTab("music");
        const tempoEdge = await p.evaluate(() => {
          const t = document.getElementById("play-tempo"), out = document.getElementById("play-tempo-out");
          const ref = document.getElementById("play-song").getBoundingClientRect();
          const orig = t.value, rows = [];
          for (const v of [50, 100, 150]) {
            t.value = v; t.dispatchEvent(new Event("input"));
            const o = out.getBoundingClientRect(), s = t.getBoundingClientRect();
            const range = document.createRange(); range.selectNodeContents(out);
            const txt = range.getBoundingClientRect();
            rows.push({ v, text: out.textContent.trim(), outL: o.left, outR: o.right, txtR: txt.right, sliderL: s.left, sliderR: s.right });
          }
          t.value = orig; t.dispatchEvent(new Event("input"));
          return { refR: ref.right, rows };
        });
        const r0 = tempoEdge.rows[0];
        check("play: tempo readout's right edge matches the sheet rows and its width is fixed for 50%–150% at " + name,
          tempoEdge.rows.every((r) => Math.abs(r.outR - tempoEdge.refR) <= 1 && r.txtR <= r.outR + 0.5
            && r.outL === r0.outL && r.sliderL === r0.sliderL && r.sliderR === r0.sliderR && r.text === r.v + "%"),
          JSON.stringify(tempoEdge));
      }
      await p.evaluate(() => document.getElementById("play-toggle").click());
      await p.waitForFunction(() => {
        const st = window.__pfTest.play.state();
        return st.playing === true && st.wait === true && st.step === 0 && st.beat >= 0;
      }, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 80));
      const playFit = await playViewportChrome();
      check("play: header is hidden and the play area fills the viewport at " + name,
        playFit.headerVisible === false && playFit.playing === true && playFit.scrollY === 0
          && playFit.scrollHeight <= playFit.innerHeight
          && playFit.keysBottom <= playFit.innerHeight
          && playFit.wrapTop <= playFit.padTop + 1
          && playFit.wrapBottom >= playFit.innerHeight - playFit.padBottom - 1,
        JSON.stringify(playFit));
      const playHit = await waitingNoteGeometry();
      check("play: waiting note lands at the keyboard at " + name,
        hitLineAtKeys(playHit), JSON.stringify(playHit));
      await p.click("#play-pause");
      await p.waitForFunction(() => window.__pfTest.play.state().playing === false && !document.getElementById("play-sheet").hidden, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 80));
      const pausedFit = await playViewportChrome();
      check("play: header stays hidden, the play area size is unchanged, and the page does not scroll after Pause at " + name,
        pausedFit.headerVisible === false && pausedFit.scrollY === 0
          && pausedFit.scrollHeight <= pausedFit.innerHeight
          && pausedFit.keysBottom <= pausedFit.innerHeight
          && pausedFit.playing === false && pausedFit.sheetOpen === true
          && pausedFit.wrapTop === playFit.wrapTop && pausedFit.wrapH === playFit.wrapH
          && pausedFit.wrapTop === openFit.wrapTop && pausedFit.wrapH === openFit.wrapH
          && pausedFit.wrapTop <= pausedFit.padTop + 1
          && pausedFit.wrapBottom >= pausedFit.innerHeight - pausedFit.padBottom - 1,
        JSON.stringify({ open: openFit, playing: playFit, paused: pausedFit }));
    }

    // Song-sized keyboard with real proportions, perspective highway, notes landing on their keys.
    async function pauseToSheet() {
      if (await p.evaluate(() => window.__pfTest.play.state().playing)) await p.click("#play-pause");
      await p.waitForFunction(() => !window.__pfTest.play.state().playing && !document.getElementById("play-sheet").hidden, { timeout: 8000 });
      await p.evaluate(() => window.__pfTest.play.sheetTab("music"));
    }
    for (const [song, rung, lo, hi] of [["mary-had-a-little-lamb", "rh", 60, 72], ["over-in-the-meadow", "full", 48, 72]]) {
      await pauseToSheet();
      await selectPlaySong(song);
      await p.waitForFunction((s) => window.__pfTest.play.state().song === s && window.__pfTest.play.state().steps > 0, { timeout: 8000 }, song);
      if (await p.evaluate(() => window.__pfTest.play.state().rung) !== rung) {
        await p.select("#play-rung", rung);
      }
      await p.waitForFunction((r, lo, hi) => {
        const notes = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
        return window.__pfTest.play.state().rung === r && Math.min(...notes) === lo && Math.max(...notes) === hi;
      }, { timeout: 8000 }, rung, lo, hi);
      for (const [name, w, h] of [["390x844", 390, 844], ["360x640", 360, 640], ["915x412", 915, 412], ["740x360", 740, 360]]) {
        await pauseToSheet();
        await p.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await new Promise((r) => setTimeout(r, 300));
        await p.evaluate(() => document.getElementById("play-restart").click()); // no-op when hidden (already at the start)
        await p.evaluate(() => document.getElementById("play-toggle").click());
        await p.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.wait && s.step === 0 && s.beat >= 0; }, { timeout: 8000 });
        await new Promise((r) => setTimeout(r, 80));
        const g = await p.evaluate(() => {
          const land = matchMedia("(orientation: landscape) and (max-height: 540px)").matches;
          const cap = land ? 0.40 : 0.33;
          const kb = document.getElementById("keyboard").getBoundingClientRect();
          const sc = document.getElementById("kb-scroll");
          const scr = sc.getBoundingClientRect();
          const P = window.__pfTest.play.prop;
          const wkEl = document.querySelector("#keyboard .key.white");
          const wk = { width: wkEl.offsetWidth, height: wkEl.offsetHeight };
          const bk = document.querySelector("#keyboard .key.black");
          const bkr = bk ? { height: bk.offsetHeight } : null;
          const cv = document.getElementById("highway");
          const hr = cv.getBoundingClientRect();
          const dpr = window.devicePixelRatio || 1;
          const data = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
          const amber = (i) => data[i + 3] > 150 && data[i] > 170 && data[i + 1] > 110 && data[i + 2] < 125;
          let row = -1;
          for (let y = cv.height - 1; y >= 0 && row < 0; y--) {
            for (let x = 0; x < cv.width; x++) if (amber((y * cv.width + x) * 4)) { row = y; break; }
          }
          const spans = [];
          if (row >= 0) {
            let s = -1;
            for (let x = 0; x <= cv.width; x++) {
              const on = x < cv.width && amber((row * cv.width + x) * 4);
              if (on && s < 0) s = x;
              if (!on && s >= 0) { spans.push(hr.left + (s + x) / 2 / dpr); s = -1; }
            }
          }
          const st = window.__pfTest.play.state();
          const kbEl = document.getElementById("keyboard");
          const offsets = st.next.map((n) => {
            const el = document.querySelector('#keyboard .key[data-note="' + n + '"]');
            if (!el) return 99;
            const r = el.getBoundingClientRect();
            const c = r.left + r.width / 2;
            return spans.length ? Math.min(...spans.map((x) => Math.abs(x - c))) : 99;
          });
          const se = document.scrollingElement || document.documentElement;
          return {
            land, cap,
            ratio: +(wk.height / wk.width).toFixed(2),
            blackLen: +P.blackLen().toFixed(2),
            keyShare: +(kb.height / innerHeight).toFixed(3),
            hwShare: +(hr.height / innerHeight).toFixed(3),
            kbW: Math.round(kb.width), fillW: Math.round(scr.width - 8),
            centered: Math.abs((kb.left + kb.right) / 2 - (scr.left + scr.right) / 2) <= 1,
            noteBottom: row < 0 ? null : +(hr.top + (row + 1) / dpr).toFixed(1),
            keysTop: +scr.top.toFixed(1),
            next: st.next, offsets: offsets.map((o) => +o.toFixed(1)),
            tilt: st.tilt, tiltClass: kbEl.classList.contains("kb-tilt"),
            scrolls: se.scrollHeight > innerHeight || se.scrollWidth > innerWidth || window.scrollY !== 0,
            drawMs: +window.__pfTest.play.drawMs(30).toFixed(3)
          };
        });
        const capped = g.keyShare >= g.cap - 0.003;
        check("play: " + song + " " + rung + " at " + name + ": capped 2D key height, highway majority, note on its key",
          g.ratio > 1 && (g.blackLen == null || (g.blackLen >= 0.6 && g.blackLen <= 0.65))
            && g.keyShare <= g.cap + 0.003 && g.hwShare >= 0.5 && !g.scrolls && g.centered
            && (capped || g.kbW >= g.fillW - 1)
            && g.tilt === 0 && g.tiltClass === false
            && g.kbW >= g.fillW - 1
            && g.noteBottom != null && Math.abs(g.keysTop - g.noteBottom) <= 3
            && g.next.length > 0 && g.offsets.every((o) => o <= 3)
            && g.drawMs < 4,
          JSON.stringify(g));
      }
    }
    await pauseToSheet();

    // New songs: each part loads, the keyboard shows exactly the part's range, and playback waits for and follows the keys.
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await new Promise((r) => setTimeout(r, 300));
    for (const [song, ranges, count] of [
      ["row-your-boat", { rh: [60, 72], roots: [48, 72], full: [48, 72] }, 27],
      ["itsy-bitsy-spider", { rh: [55, 67], roots: [48, 67], full: [48, 67] }, 47]
    ]) {
      await pauseToSheet();
      await selectPlaySong(song);
      await p.waitForFunction((s) => window.__pfTest.play.state().song === s && window.__pfTest.play.state().steps > 0, { timeout: 8000 }, song);
      const meta = await p.evaluate(async (s) => {
        const j = await (await fetch("songs/" + s + "/song.json")).json();
        const buf = await (await fetch("songs/" + s + "/rh.mid")).arrayBuffer();
        const m = window.__pfTest.play.parse(buf);
        return { time: j.time, pd: j.public_domain, score: j.score, sources: j.sources.length,
          rungs: [...document.querySelectorAll("#play-rung option")].map((o) => o.value), bpb: m.beatsPerBar, notes: m.notes.length,
          bpm: Math.round(m.bpm) };
      }, song);
      check("play: " + song + " loads with right hand, roots and full parts, in 6/8, public domain, with sources",
        meta.rungs.join(",") === "rh,roots,full" && meta.time === "6/8" && meta.bpb === 3 && meta.pd === true
          && meta.sources >= 2 && meta.notes === count && meta.bpm === 90 && meta.score > 0,
        JSON.stringify(meta));
      for (const rung of ["rh", "roots", "full"]) {
        await pauseToSheet();
        if (await p.evaluate(() => window.__pfTest.play.state().rung) !== rung) await p.select("#play-rung", rung);
        const [pLo, pHi] = ranges[rung];
        // Default Octaves: the C at or below the part's lowest note to the C at or above its highest.
        const lo = pLo - pLo % 12, hi = Math.max(lo + 12, pHi + (12 - pHi % 12) % 12);
        await p.waitForFunction((r, lo, hi) => {
          const n = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
          return window.__pfTest.play.state().rung === r && Math.min(...n) === lo && Math.max(...n) === hi;
        }, { timeout: 8000 }, rung, lo, hi);
        const kr = await p.evaluate(() => {
          const st = window.__pfTest.play.state();
          const keys = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
          const played = [].concat(...st.stepNotes);
          return { keys: keys.length, lo: Math.min(...keys), hi: Math.max(...keys), pLo: Math.min(...played), pHi: Math.max(...played),
            rangeLow: st.rangeLow, rangeHigh: st.rangeHigh };
        });
        check("play: " + song + " " + rung + " shows the part's keys (" + pLo + "-" + pHi + ") in the default Octaves range (" + lo + "-" + hi + ")",
          kr.lo === lo && kr.hi === hi && kr.keys === hi - lo + 1 && kr.pLo === pLo && kr.pHi === pHi
            && kr.rangeLow === lo && kr.rangeHigh === hi, JSON.stringify(kr));
      }
      await pauseToSheet();
      await p.select("#play-rung", "rh");
      await p.waitForFunction(() => window.__pfTest.play.state().rung === "rh", { timeout: 8000 });
      await p.evaluate(() => document.getElementById("play-restart").click()); // no-op when hidden (already at the start)
      await p.evaluate(() => document.getElementById("play-toggle").click());
      await p.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.wait && s.step === 0; }, { timeout: 8000 });
      const firstNotes = await p.evaluate(() => window.__pfTest.play.state().stepNotes.slice(0, 4));
      // Wait mode: the clock stops at the first note until its key is played.
      const beatAt = () => p.evaluate(() => window.__pfTest.play.state().beat);
      let b1 = await beatAt();
      for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 150)); const b2 = await beatAt(); if (b2 === b1 && b2 > -1) break; b1 = b2; }
      await new Promise((r) => setTimeout(r, 300));
      const waiting = await p.evaluate(() => ({ step: window.__pfTest.play.state().step, beat: window.__pfTest.play.state().beat }));
      const stopped = waiting.beat === b1;
      const tries = [];
      for (let k = 0; k < firstNotes.length; k++) {
        let n = 0;
        while ((await p.evaluate(() => window.__pfTest.play.state().step)) === k && n < 40) {
          await p.evaluate((ns) => { ns.forEach((x) => window.__pfTest.feed([0x90, x, 90])); ns.forEach((x) => window.__pfTest.feed([0x80, x, 0])); }, firstNotes[k]);
          n++;
          await new Promise((r) => setTimeout(r, 150));
        }
        tries.push(n);
      }
      const after = await p.evaluate(() => window.__pfTest.play.state());
      check("play: " + song + " right hand plays: waits at the first note, then follows the keys",
        stopped && waiting.step === 0 && after.step >= 4 && after.playing === true && tries.every((n) => n < 40),
        JSON.stringify({ firstNotes, waiting, stopped, tries, stepAfter: after.step, beat: +after.beat.toFixed(2) }));
    }
    await pauseToSheet();
    await selectPlaySong("mary-had-a-little-lamb");
    await p.waitForFunction(() => window.__pfTest.play.state().song === "mary-had-a-little-lamb" && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    if (await p.evaluate(() => window.__pfTest.play.state().rung) !== "rh") await p.select("#play-rung", "rh");
    await p.waitForFunction(() => window.__pfTest.play.state().rung === "rh", { timeout: 8000 });

    // Range on Mary RH (C4-G4): each mode and its Left / Right increments, edge silhouettes, full width, key height and saving.
    const rangeState = () => p.evaluate(() => {
      const st = window.__pfTest.play.state();
      return { mode: window.__pfTest.play.keysMode(), pref: window.__pfTest.play.keysPref(), saved: localStorage.getItem("aplus.playkeys.v1"),
        rangeLow: st.rangeLow, rangeHigh: st.rangeHigh,
        outs: document.getElementById("play-range-left-out").textContent + "/" + document.getElementById("play-range-right-out").textContent,
        disabled: ["left-dec", "left-inc", "right-dec", "right-inc"].map((id) => document.getElementById("play-range-" + id).disabled ? 1 : 0).join("") };
    });
    const pickRangeMode = async (mode) => {
      await showPlaySheetTab("display");
      await openDisplayTab(p, "keyboard");
      // Re-picking the same pill fires no change, so go via another pill to start from 0 / 0.
      if (await p.evaluate(() => window.__pfTest.play.keysMode()) === mode) await p.click('#play-keys input[value="' + (mode === "keys" ? "groups" : "keys") + '"]');
      await p.click('#play-keys input[value="' + mode + '"]');
    };
    const stepRange = async (side, n) => { for (let i = 0; i < n; i++) await p.click("#play-range-" + side + "-inc"); };
    for (const [mode, left, right, lo, hi, silL, silR] of [
      ["keys", 0, 0, 60, 67, null, 68], ["keys", 1, 1, 59, 69, 58, 70], ["keys", 2, 0, 57, 67, 56, 68], ["keys", 0, 3, 60, 72, null, 73],
      ["groups", 0, 0, 60, 71, null, null], ["groups", 1, 0, 53, 71, null, null], ["groups", 0, 2, 60, 83, null, null],
      ["octaves", 0, 0, 60, 72, null, null], ["octaves", 1, 0, 48, 72, null, null], ["octaves", 0, 1, 60, 84, null, null]
    ]) {
      await pauseToSheet();
      await pickRangeMode(mode);
      await stepRange("left", left);
      await stepRange("right", right);
      await p.waitForFunction((lo, hi) => {
        const n = [...document.querySelectorAll("#keyboard .key")].map((k) => +k.dataset.note);
        return Math.min(...n) === lo && Math.max(...n) === hi;
      }, { timeout: 8000 }, lo, hi);
      await p.evaluate(() => document.getElementById("play-restart").click()); // no-op when hidden (already at the start)
      await p.evaluate(() => document.getElementById("play-toggle").click());
      await p.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.wait && s.step === 0 && s.beat >= 0; }, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 120));
      const km = await p.evaluate(() => {
        const kb = document.getElementById("keyboard"), kbr = kb.getBoundingClientRect(), sc = document.getElementById("kb-scroll");
        const blacks = [...kb.querySelectorAll(".key.black")];
        const blackFront = blacks[0] ? blacks[0].getBoundingClientRect().width : 0;
        const sil = [...kb.querySelectorAll(".key-silhouette")].map((e) => {
          const r = e.getBoundingClientRect();
          const cs = getComputedStyle(e);
          const blackCs = blacks[0] ? getComputedStyle(blacks[0]) : null;
          return {
            note: +e.dataset.note,
            side: e.classList.contains("left") ? "L" : "R",
            hidden: e.getAttribute("aria-hidden"),
            w: +r.width.toFixed(1),
            look: e.getAttribute("aria-hidden") === "true" && cs.pointerEvents === "none"
              && cs.backgroundImage.includes("linear-gradient")
              && (!blackCs || cs.backgroundImage === blackCs.backgroundImage),
            inside: r.left >= kbr.left - 1 && r.right <= kbr.right + 1
          };
        });
        const bw = blackFront;
        const st = window.__pfTest.play.state(), kh = window.__pfTest.play.keyHeight();
        const keys = kb.querySelectorAll(".key").length;
        return { mode: window.__pfTest.play.keysMode(), pref: window.__pfTest.play.keysPref(), saved: localStorage.getItem("aplus.playkeys.v1"), keys, rangeLow: st.rangeLow, rangeHigh: st.rangeHigh,
          sil, blackW: bw, kbW: Math.round(kbr.width), fillW: Math.round(sc.getBoundingClientRect().width - 8), tilt: st.tilt,
          keyH: Math.round(kh.now), shownH: Math.round(innerHeight - kbr.top - 7), playing: st.playing };
      });
      const wantSil = [silL != null ? silL + "L" : null, silR != null ? silR + "R" : null].filter(Boolean).join(",");
      const label = mode + " " + left + "/" + right;
      check("play: Range " + label + " on Mary RH shows " + lo + "-" + hi + " with edge half keys [" + wantSil + "] colored like the black keys, full width, key height kept, saved",
        km.mode === mode && km.pref.left === left && km.pref.right === right && km.saved === JSON.stringify({ mode, left, right })
          && km.keys === hi - lo + 1 && km.rangeLow === lo && km.rangeHigh === hi
          && km.sil.map((x) => x.note + x.side).join(",") === wantSil
          && km.sil.every((x) => x.hidden === "true" && x.inside && x.look && Math.abs(x.w - km.blackW / 2) <= 1)
          && km.kbW >= km.fillW - 1 && Math.abs(km.shownH - km.keyH) <= 2 && km.playing,
        JSON.stringify(km));
    }

    // Stepper buttons: minus steps back, switching mode resets to 0 / 0, caps disable plus.
    await pauseToSheet();
    await pickRangeMode("keys");
    await stepRange("left", 2);
    await stepRange("right", 1);
    const st1 = await rangeState();
    await p.click("#play-range-left-dec");
    await p.click("#play-range-right-dec");
    const st2 = await rangeState();
    await stepRange("right", 1);
    await p.click('#play-keys input[value="octaves"]');
    const st3 = await rangeState();
    await stepRange("left", 3);
    await stepRange("right", 3);
    const st4 = await rangeState();
    await pickRangeMode("groups");
    await stepRange("left", 6);
    const st5 = await rangeState();
    await pickRangeMode("keys");
    await stepRange("left", 14);
    const st6 = await rangeState();
    check("play: Range steppers step back with minus, switching Keys / Groups / Octaves resets to 0 / 0, and plus disables at each mode's cap",
      st1.outs === "2/1" && st1.rangeLow === 57 && st1.rangeHigh === 69 && st1.disabled === "0000"
        && st2.outs === "1/0" && st2.rangeLow === 59 && st2.rangeHigh === 67 && st2.disabled === "0010"
        && st3.mode === "octaves" && st3.outs === "0/0" && st3.rangeLow === 60 && st3.rangeHigh === 72 && st3.disabled === "1010"
        && st4.outs === "3/3" && st4.rangeLow === 24 && st4.rangeHigh === 108 && st4.disabled === "0101"
        && st5.outs === "6/0" && st5.disabled === "0110"
        && st6.outs === "14/0" && st6.disabled === "0110",
      JSON.stringify({ st1, st2, st3, st4, st5, st6 }));

    // Older saved choices migrate; corrupt or missing values fall back to Octaves 0 / 0.
    const migrated = {};
    for (const [raw, want] of [["tight", "keys 0/0"], ["plus", "keys 1/1"], ["groups", "groups 0/0"], ["coctave", "octaves 0/0"], ["octave", "octaves 0/0"],
      ["{bad json", "octaves 0/0"], ['{"mode":"wide","left":2}', "octaves 0/0"], [null, "octaves 0/0"],
      ['{"mode":"keys","left":2,"right":1}', "keys 2/1"]]) {
      await p.evaluate((raw) => { if (raw == null) localStorage.removeItem("aplus.playkeys.v1"); else localStorage.setItem("aplus.playkeys.v1", raw); }, raw);
      await p.reload({ waitUntil: "networkidle0" });
      await p.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
      await showPlaySheetTab("display");
      await openDisplayTab(p, "keyboard");
      const m = await rangeState();
      const radio = await p.evaluate(() => (document.querySelector('#play-keys input[name="play-keys"]:checked') || {}).value);
      migrated[String(raw)] = m.mode + " " + m.outs + (radio === m.mode ? "" : " radio=" + radio) + " range " + m.rangeLow + "-" + m.rangeHigh;
    }
    check("play: saved Range migrates old Tight, Plus One, Groups, C Octave and Octave choices, and falls back to Octaves 0 / 0",
      migrated.tight === "keys 0/0 range 60-67" && migrated.plus === "keys 1/1 range 59-69" && migrated.groups === "groups 0/0 range 60-71"
        && migrated.coctave === "octaves 0/0 range 60-72" && migrated.octave === "octaves 0/0 range 60-72"
        && migrated["{bad json"] === "octaves 0/0 range 60-72" && migrated['{"mode":"wide","left":2}'] === "octaves 0/0 range 60-72"
        && migrated.null === "octaves 0/0 range 60-72" && migrated['{"mode":"keys","left":2,"right":1}'] === "keys 2/1 range 57-69",
      JSON.stringify(migrated));
    await pauseToSheet();
    await p.evaluate(() => localStorage.removeItem("aplus.playkeys.v1"));
    await p.reload({ waitUntil: "networkidle0" });
    await p.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.play.state().steps > 0, { timeout: 8000 });

    // Tilted keys and straight lanes: notes land on the keys' top edge.
    await pauseToSheet();
    await selectPlaySong("mary-had-a-little-lamb");
    await p.waitForFunction(() => window.__pfTest.play.state().song === "mary-had-a-little-lamb" && window.__pfTest.play.state().steps > 0, { timeout: 8000 });
    if (await p.evaluate(() => window.__pfTest.play.state().rung) !== "rh") await p.select("#play-rung", "rh");
    await p.waitForFunction(() => window.__pfTest.play.state().rung === "rh", { timeout: 8000 });
    const fixedStyle = await p.evaluate(() => ({ far: window.__pfTest.play.state().farScale, tilt: window.__pfTest.play.state().tilt,
      toggle: !!document.getElementById("play-style"), tiltClass: document.getElementById("keyboard").classList.contains("kb-tilt") }));
    check("play: straight lanes and keys tilted only as needed, with no style toggle in the menu",
      fixedStyle.far === 1 && fixedStyle.tilt >= 0 && fixedStyle.tilt <= 60 && fixedStyle.tiltClass === (fixedStyle.tilt > 0)
        && fixedStyle.toggle === false, JSON.stringify(fixedStyle));
    const tiltUnit = await p.evaluate(() => {
      const f = (w, n, h) => window.__pfTest.play.keyFit(w, n, h);
      const onScreen = (w, n, r) => +(r.ratio * w / n * Math.cos(r.tilt * Math.PI / 180)).toFixed(2);
      const fit = f(720, 13, 144), clamp = f(720, 9, 144), tiny = f(720, 9, 40);
      const range = window.__pfTest.play.keyRange;
      return {
        flatWhenFits: f(374, 9, 278), flatH: onScreen(374, 9, f(374, 9, 278)), fit: fit.tilt, fitH: onScreen(720, 13, fit),
        fewer: f(720, 9, 200).tilt, more: f(720, 13, 200).tilt,
        portrait: f(374, 13, 278).tilt, landscape: f(720, 13, 144).tilt,
        clamp, clampH: onScreen(720, 9, clamp), tiny, tinyH: onScreen(720, 9, tiny),
        rangePort: range(374, 9, 844), rangeLand: range(720, 9, 360), rangeFew: range(100, 30, 844)
      };
    });
    check("play: key fit fills the height, tilts at least 12° (bench view), more with fewer keys and in landscape, then shortens the keys past 60°",
      tiltUnit.flatWhenFits.tilt === 12 && Math.abs(tiltUnit.flatH - 4.5 * 374 / 9) < 0.01 && tiltUnit.fit > 12 && tiltUnit.fit < 60
        && tiltUnit.fitH <= 144 && tiltUnit.fitH >= 143
        && tiltUnit.fewer > tiltUnit.more && tiltUnit.landscape > tiltUnit.portrait
        && tiltUnit.clamp.tilt === 60 && tiltUnit.clamp.ratio < 4.5 && Math.abs(tiltUnit.clampH - 144) < 0.01
        && tiltUnit.tiny.tilt === 60 && Math.abs(tiltUnit.tinyH - 40) < 0.01,
      JSON.stringify(tiltUnit));
    check("play: key height range runs from a small strip to flat full-width keys, at most 60% of the screen",
      Math.abs(tiltUnit.rangePort.max - 4.5 * 374 / 9) < 0.01 && Math.abs(tiltUnit.rangePort.min - 84.4) < 0.01
        && Math.abs(tiltUnit.rangeLand.max - 216) < 0.01 && tiltUnit.rangeLand.min === 48
        && tiltUnit.rangeFew.min === tiltUnit.rangeFew.max,
      JSON.stringify({ port: tiltUnit.rangePort, land: tiltUnit.rangeLand, few: tiltUnit.rangeFew }));
    for (const [name, w, h] of [["390x844", 390, 844], ["740x360", 740, 360]]) {
      await pauseToSheet();
      await p.setViewport({ width: w, height: h, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await new Promise((r) => setTimeout(r, 300));
      await p.evaluate(() => document.getElementById("play-restart").click()); // no-op when hidden (already at the start)
      await p.evaluate(() => document.getElementById("play-toggle").click());
      await p.waitForFunction(() => { const s = window.__pfTest.play.state(); return s.playing && s.wait && s.step === 0 && s.beat >= 0; }, { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 80));
      const tg = await p.evaluate(() => {
        const cv = document.getElementById("highway"), hr = cv.getBoundingClientRect(), dpr = devicePixelRatio;
        const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
        const amber = (i) => d[i + 3] > 150 && d[i] > 170 && d[i + 1] > 110 && d[i + 2] < 125;
        let row = -1;
        for (let y = cv.height - 1; y >= 0 && row < 0; y--) for (let x = 0; x < cv.width; x++) if (amber((y * cv.width + x) * 4)) { row = y; break; }
        const xs = [];
        if (row >= 0) for (let x = 0; x < cv.width; x++) if (amber((row * cv.width + x) * 4)) xs.push(x);
        const st = window.__pfTest.play.state();
        const sc = document.getElementById("kb-scroll"), kb = document.getElementById("keyboard");
        const next = kb.querySelector('.key[data-note="' + st.next[0] + '"]');
        const nr = next ? next.getBoundingClientRect() : null;
        const topCx = nr ? nr.left + nr.width / 2 : null;
        const kbr = kb.getBoundingClientRect();
        const whites = [...kb.querySelectorAll(".key.white")].map((e) => e.getBoundingClientRect());
        const se = document.scrollingElement || document.documentElement;
        const scb = sc.getBoundingClientRect();
        return {
          noteBottom: row < 0 ? null : +(hr.top + (row + 1) / dpr).toFixed(1),
          keyTopEdge: +kbr.top.toFixed(1),
          dx: xs.length && topCx != null ? +(hr.left + (xs[0] + xs[xs.length - 1]) / 2 / dpr - topCx).toFixed(1) : null,
          tilt: st.tilt,
          frontWider: false,
          keysInside: Math.max(...whites.map((r) => r.bottom)) <= scb.bottom + 1,
          scrolls: se.scrollHeight > innerHeight || window.scrollY !== 0
        };
      });
      check("play: keys at " + name + " (tilt " + tg.tilt + "°): the waiting note lands on the key's top edge",
        tg.noteBottom != null && Math.abs(tg.noteBottom - tg.keyTopEdge) <= 3 && tg.dx != null && Math.abs(tg.dx) <= 3
          && tg.frontWider === (tg.tilt > 0) && tg.keysInside && !tg.scrolls,
        JSON.stringify(tg));
    }

    // Right-side 3D handles are parked with the 3D keyboard.
    const handleState = await p.evaluate(() => {
      const hid = (id) => {
        const el = document.getElementById(id);
        if (!el) return { missing: true };
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return { missing: false, hiddenAttr: el.hidden, display: cs.display, w: Math.round(r.width), h: Math.round(r.height) };
      };
      const kb = document.getElementById("kb-scroll").getBoundingClientRect();
      return {
        height: hid("key-height"),
        face: hid("key-face"),
        pianoBottom: Math.round(kb.bottom),
        vh: window.innerHeight,
        no3d: !document.querySelector("#keyboard canvas.kb-3d-canvas")
      };
    });
    check("play: the right-side front-edge and height handles are hidden, and the 2D piano stays at the bottom",
      handleState.no3d
        && (handleState.height.missing || handleState.height.hiddenAttr || handleState.height.display === "none" || handleState.height.h === 0)
        && (handleState.face.missing || handleState.face.hiddenAttr || handleState.face.display === "none" || handleState.face.h === 0)
        && handleState.pianoBottom >= handleState.vh - 16,
      JSON.stringify(handleState));

    const taps = await p.evaluate(() => {
      const kb = document.getElementById("keyboard");
      const hitNote = (x, y) => {
        const el = document.elementFromPoint(x, y);
        const got = el && el.closest && el.closest("#keyboard .key");
        return got && !got.classList.contains("key-silhouette") ? +got.dataset.note : null;
      };
      const keys = [...kb.querySelectorAll(".key")];
      let hits = 0, miss = [], faceHits = 0, faceMiss = [], blacks = 0;
      for (const el of keys) {
        const r = el.getBoundingClientRect();
        const note = +el.dataset.note;
        const mid = hitNote(r.left + r.width / 2, r.top + r.height / 2);
        if (mid === note) hits++; else miss.push({ want: note, got: mid });
        if (el.classList.contains("black")) {
          blacks++;
          const face = hitNote(r.left + r.width / 2, r.top + r.height * 0.75);
          if (face === note) faceHits++; else faceMiss.push({ want: note, got: face });
        }
      }
      return { hits, keys: keys.length, miss, faceHits, faceMiss, blacks };
    });
    check("play: tapping a 2D key center and a black front face hits that key",
      taps.hits === taps.keys && taps.keys > 0 && taps.faceHits === taps.blacks
        && taps.miss.length === 0 && taps.faceMiss.length === 0,
      JSON.stringify(taps));

    await pauseToSheet();
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await new Promise((r) => setTimeout(r, 300));
    await showPlaySheetTab("test");
    const testTab = await p.evaluate(() => {
      const vis = (el) => !!(el && !el.hidden && el.getBoundingClientRect().height > 0 && getComputedStyle(el).display !== "none");
      const kb = document.getElementById("kb-scroll").getBoundingClientRect();
      const card = document.querySelector(".play-sheet-card");
      const cr = card ? card.getBoundingClientRect() : { bottom: 0 };
      return {
        tab: window.__pfTest.play.state().sheetTab,
        stats: vis(document.getElementById("panel-stats")),
        song: vis(document.getElementById("play-song")),
        noToTest: !document.getElementById("play-to-test"),
        playMode: document.body.classList.contains("mode-play"),
        highwayOn: getComputedStyle(document.getElementById("highway")).display !== "none",
        cardOverKeys: cr.bottom > kb.top + 1,
        pianoBottom: Math.round(kb.bottom),
        vh: window.innerHeight,
        keyCount: document.querySelectorAll("#keyboard .key").length
      };
    });
    check("play: the Test panel shows Stats on the shared piano, with no separate Test screen",
      testTab.tab === "test" && testTab.stats === true && testTab.song === false
        && testTab.noToTest && testTab.playMode === true && testTab.highwayOn === true
        && testTab.cardOverKeys === false && testTab.pianoBottom >= testTab.vh - 16
        && testTab.keyCount > 0,
      JSON.stringify(testTab));
    await p.close();
  });

  // Press-down semi-fill: buttons, pills, view tabs, and song rows flash a 26% accent wash with an accent edge while pressed.
  await section("press fill", async () => {
    const p = await browser.newPage();
    await p.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await p.goto(URL, { waitUntil: "networkidle0" });
    const cdp = await p.createCDPSession();
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const press = async (sel) => {
      const { root } = await cdp.send("DOM.getDocument");
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: sel });
      if (!nodeId) return { missing: sel };
      const read = () => p.evaluate((sel) => {
        const el = document.querySelector(sel);
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const probe = document.createElement("span");
        probe.style.background = "color-mix(in srgb, var(--accent) 26%, var(--bg-elev))";
        document.body.appendChild(probe);
        const want = getComputedStyle(probe).backgroundColor;
        probe.style.background = "var(--accent)";
        const accent = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return { bg: cs.backgroundColor, border: cs.borderTopColor, fill: cs.filter, want, accent,
          rect: [r.x, r.y, r.width, r.height].map((v) => Math.round(v * 10) / 10).join(",") };
      }, sel);
      const rest = await read();
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["active"] });
      const down = await read();
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
      return { rest: rest.bg, down: down.bg, pressed: down.bg === down.want, accentBorder: down.border === down.accent,
        solid: down.bg === down.accent, dim: down.fill, sameSize: rest.rect === down.rect };
    };
    const open = async (sel) => { await p.evaluate((s) => document.querySelector(s).click(), sel); await pause(350); };
    const menu = await press("#play-menu-songs");
    await open("#play-menu-display");
    const back = await press("#play-menu-back");
    await openDisplayTab(p, "keyboard");
    const groups = await press('.play-keys-modes label:has(input[value="groups"])');
    const octaves = await press('.play-keys-modes label:has(input:checked)');
    const plus = await press("#play-range-left-inc");
    const minusOff = await press("#play-range-left-dec");
    await open("#play-menu-back");
    await open("#play-menu-songs");
    const row = await press('.play-song-list [role="option"]');
    const play = await press("#play-toggle");
    await open("#play-menu-back");
    await open("#play-menu-sound");
    const viewTab = await press('#play-sound-tab-row label:not(:has(input:checked))');
    const key = await press("button.key.white");
    const fills = [menu, back, groups, octaves, plus, row, viewTab];
    check("press: buttons, pills, view tabs, and song rows get the 26% accent semi-fill and accent edge while pressed, with no layout shift; disabled, Play, and keys stay as they are",
      fills.every((f) => f.pressed && f.accentBorder && f.sameSize)
        && minusOff.down === minusOff.rest && minusOff.sameSize
        && play.solid && play.dim === "brightness(0.88)" && play.sameSize
        && key.down === key.rest,
      JSON.stringify({ menu, back, groups, octaves, plus, row, viewTab, minusOff, play, key }));
    await p.close();
  });

  // Key Fountain: Display > Theme > Effects, Off | On Press | On Hits (default Off).
  await section("Key Fountain", async () => {
    const q = await browser.newPage();
    await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await q.goto(URL, { waitUntil: "load" });
    await q.evaluate(() => localStorage.removeItem("aplus.fountain.v1"));
    await q.reload({ waitUntil: "load" });
    await q.waitForFunction(() => window.__pfTest && window.__pfTest.play && window.__pfTest.fountain);
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    await pause(700);
    const f = () => q.evaluate(() => { const F = window.__pfTest.fountain; return { mode: F.mode(), n: F.activeCount(), run: F.running(), o: F.origin(), held: F.heldCount() }; });
    const midi = async (n) => { await q.evaluate((n) => window.__pfTest.feed([0x90, n, 100]), n); await pause(110); await q.evaluate((n) => window.__pfTest.feed([0x80, n, 0]), n); };
    // Hold for ~850ms, sampling every 100ms: the stream must keep going well past the initial burst's ~650ms life.
    const holdSamples = async () => { const out = []; for (let i = 0; i < 8; i++) { await pause(100); out.push(await f()); } return out; };
    const streams = (a) => a.length > 0 && a.every((x) => x.held === 1 && x.n > 0 && x.run);
    const pick = async (v) => { await q.evaluate((v) => document.querySelector('#play-fountain-mode input[value="' + v + '"]').click(), v); await pause(60); };
    const sheet = async (open, tab) => { await q.evaluate((o, t) => { window.__pfTest.play.setSheet(o); if (t) window.__pfTest.play.sheetTab(t); }, open, tab || null); await pause(350); };
    await sheet(true, "display");
    await openDisplayTab(q, "theme");
    const ui = await q.evaluate(() => {
      const fs = document.getElementById("play-effects");
      const labels = [...fs.querySelectorAll("#play-fountain-mode label")], lr = labels.map((l) => l.getBoundingClientRect());
      return { sections: [...document.querySelectorAll("#play-display-theme fieldset")].map((x) => x.id).join(","), legend: fs.querySelector("legend").textContent,
        labels: labels.map((l) => l.textContent.trim()).join("|"), checked: (fs.querySelector("input:checked") || {}).value, border: getComputedStyle(fs).borderTopWidth,
        oneRow: lr.every((r) => Math.abs(r.top - lr[0].top) < 1 && r.left >= 0 && r.right <= 390) && labels.every((l) => l.scrollWidth <= l.clientWidth + 1) };
    });
    await midi(60);
    const off = await f();
    await pick("press");
    const saved = JSON.parse(await q.evaluate(() => localStorage.getItem("aplus.fountain.v1")) || "null");
    await q.reload({ waitUntil: "load" });
    await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
    await pause(600);
    const reloaded = (await f()).mode;
    // Height and Density sliders under the Key Fountain pills.
    const sl = () => q.evaluate(() => {
      const fx = document.getElementById("play-effects"), rows = [...fx.querySelectorAll(".play-fountain-row")], F = window.__pfTest.fountain;
      return { labels: rows.map((r) => r.querySelector("label").textContent).join("|"), out: rows.map((r) => r.querySelector("output").textContent).join("|"),
        api: F.height() + "|" + F.density(), dim: rows.map((r) => getComputedStyle(r).opacity).join("|"),
        below: rows.length === 3 && rows[0].getBoundingClientRect().top >= document.getElementById("play-fountain-mode").getBoundingClientRect().bottom,
        enabled: rows.every((r) => !r.querySelector("input").disabled) };
    });
    const setSl = async (k, v) => { await q.evaluate((k, v) => { const el = document.getElementById("play-fountain-" + k); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); }, k, v); await pause(60); };
    const riseAndPeak = async () => {
      await sheet(false);
      await q.evaluate(() => window.__pfTest.feed([0x90, 64, 100]));
      let rise = 0, peak = 0;
      for (let i = 0; i < 26; i++) {
        await pause(50);
        const s = await q.evaluate(() => {
          const cv = document.getElementById("play-fountain"), d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data, dpr = window.devicePixelRatio || 1;
          let my = -1;
          for (let y = 0; y < cv.height && my < 0; y++) for (let x = 0; x < cv.width; x++) if (d[(y * cv.width + x) * 4 + 3] > 20) { my = y; break; }
          const o = window.__pfTest.fountain.origin();
          return { rise: my < 0 || !o ? 0 : o.y - my / dpr, n: window.__pfTest.fountain.activeCount() };
        });
        rise = Math.max(rise, s.rise); peak = Math.max(peak, s.n);
      }
      await q.evaluate(() => window.__pfTest.feed([0x80, 64, 0]));
      await pause(1300);
      await sheet(true, "display");
      await openDisplayTab(q, "theme");
      return { rise: Math.round(rise), peak };
    };
    await sheet(true, "display");
    await openDisplayTab(q, "theme");
    const slPress = await sl();
    await pick("off");
    const slOff = await sl();
    await setSl("height", 200);
    await setSl("density", 200);
    const slOffSet = await sl();
    await q.reload({ waitUntil: "load" });
    await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
    await pause(600);
    await sheet(true, "display");
    await openDisplayTab(q, "theme");
    const slReload = await sl();
    await pick("press");
    const hi = await riseAndPeak();
    await setSl("height", 50);
    await setSl("density", 50);
    const lo = await riseAndPeak();
    await setSl("height", 100);
    await setSl("density", 100);
    await sheet(false);
    await sheet(false);
    await q.evaluate(() => window.__pfTest.feed([0x90, 64, 100]));
    const press = await f();
    const pressHeld = await holdSamples();
    const rect = await q.evaluate(() => { const r = document.querySelector('#keyboard [data-note="64"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top }; });
    await pause(1000);
    await q.evaluate(() => window.__pfTest.feed([0x80, 64, 0]));
    await pause(40);
    const pressReleased = await f();
    await pause(1000);
    const faded = await f();
    const tRect = await q.evaluate(() => { const r = document.querySelector('#keyboard [data-note="67"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.7 }; });
    await q.touchscreen.touchStart(tRect.x, tRect.y);
    const touchHeld = await holdSamples();
    await q.touchscreen.touchEnd();
    await pause(40);
    const touchReleased = await f();
    await pause(1000);
    const touchFaded = await f();
    await q.evaluate(() => window.__pfTest.feed([0x90, 62, 100]));
    await pause(300);
    await sheet(true, "display");
    await openDisplayTab(q, "theme");
    await pick("off");
    const offHeld = await f();
    await q.evaluate(() => window.__pfTest.feed([0x80, 62, 0]));
    await sheet(true, "display");
    await pick("hits");
    await sheet(true, "music");
    await q.evaluate(() => document.getElementById("play-toggle").click());
    await sheet(false);
    await q.waitForFunction(() => window.__pfTest.play.state().beat >= -0.01, { timeout: 8000 }).catch(() => {});
    const want = await q.evaluate(() => window.__pfTest.play.state().next[0]);
    const wrongNote = [61, 63, 66, 68].find((n) => n !== want);
    await midi(wrongNote);
    const wrong = await f();
    await pause(900);
    await q.evaluate((n) => window.__pfTest.feed([0x90, n, 100]), want);
    const hit = await f();
    const hitHeld = await holdSamples();
    await q.evaluate((n) => window.__pfTest.feed([0x80, n, 0]), want);
    await pause(40);
    const hitReleased = await f();
    await pause(1000);
    const hitFaded = await f();
    // Style: Sparks | Notes | Emoji under the Key Fountain pills, with the emoji box only for Emoji.
    const sty = () => q.evaluate(() => {
      const st = document.getElementById("play-fountain-style"), labs = [...st.querySelectorAll("label")], lr = labs.map((l) => l.getBoundingClientRect());
      const row = document.getElementById("play-fountain-emoji-row"), F = window.__pfTest.fountain;
      return { labels: labs.map((l) => l.textContent.trim()).join("|"), checked: (st.querySelector("input:checked") || {}).value,
        oneRow: lr.every((r) => Math.abs(r.top - lr[0].top) < 1 && r.left >= 0 && r.right <= 390) && labs.every((l) => l.scrollWidth <= l.clientWidth + 1),
        between: st.getBoundingClientRect().top >= document.getElementById("play-fountain-mode").getBoundingClientRect().bottom
          && document.getElementById("play-fountain-height").getBoundingClientRect().top >= (row.hidden ? st : row).getBoundingClientRect().bottom,
        hidden: row.hidden, val: document.getElementById("play-fountain-emoji").value, style: F.style(), glyphs: F.glyphs().join(" "),
        dim: getComputedStyle(st).opacity + "|" + (row.hidden ? "-" : getComputedStyle(row).opacity) + "|" + getComputedStyle(document.getElementById("play-fountain-style-label")).opacity };
    });
    const pickStyle = async (v) => { await q.evaluate((v) => document.querySelector('#play-fountain-style input[value="' + v + '"]').click(), v); await pause(60); };
    const typeEmoji = async (t) => { await q.evaluate(() => { const e = document.getElementById("play-fountain-emoji"); e.focus(); e.select(); }); await q.keyboard.press("Backspace"); if (t) await q.keyboard.sendCharacter(t); await pause(80); };
    const drawnPx = async () => { await sheet(false); await q.evaluate(() => window.__pfTest.feed([0x90, 64, 100])); await pause(350);
      const px = await q.evaluate(() => { const d = document.getElementById("play-fountain").getContext("2d").getImageData(0, 0, document.getElementById("play-fountain").width, document.getElementById("play-fountain").height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 30) n++; return n; });
      await q.evaluate(() => window.__pfTest.feed([0x80, 64, 0])); await pause(1300); await sheet(true, "display"); await openDisplayTab(q, "theme"); return px; };
    await pick("press");
    const stDef = await sty();
    await pick("off");
    const stOff = await sty();
    await pick("press");
    await pickStyle("notes");
    const stNotes = await sty();
    const notesPx = await drawnPx();
    await pickStyle("emoji");
    const stEmoji = await sty();
    await typeEmoji("🎹❤️\u200d🔥🌟");
    const stTyped = await sty();
    const emojiPx = await drawnPx();
    await typeEmoji("A+");
    await sheet(false); await q.evaluate(() => window.__pfTest.feed([0x90, 64, 100])); await pause(350);
    const letterCol = await q.evaluate(() => { const d = document.getElementById("play-fountain").getContext("2d").getImageData(0, 0, document.getElementById("play-fountain").width, document.getElementById("play-fountain").height).data; let n = 0, r = 0, g = 0, b = 0; for (let i = 0; i < d.length; i += 4) if (d[i + 3] >= 150) { n++; r += d[i]; g += d[i + 1]; b += d[i + 2]; } return { n, avg: n ? [r / n, g / n, b / n].map(Math.round) : [0, 0, 0], accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() }; });
    await q.evaluate(() => window.__pfTest.feed([0x80, 64, 0])); await pause(1300); await sheet(true, "display"); await openDisplayTab(q, "theme");
    await typeEmoji("🎹❤️\u200d🔥🌟");
    await q.reload({ waitUntil: "load" });
    await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
    await pause(600);
    await sheet(true, "display");
    await openDisplayTab(q, "theme");
    const stReload = await sty();
    await typeEmoji("");
    const stCleared = await sty();
    const clearedPx = await drawnPx();
    await sheet(true, "display");
    await q.evaluate(() => document.getElementById("play-display-reset-all").click());
    await pause(100);
    const reset = { mode: (await f()).mode, saved: JSON.parse(await q.evaluate(() => localStorage.getItem("aplus.fountain.v1")) || "null"), sl: await sl(), st: await sty() };
    check("fountain: Display Theme has Effects below Colors with Off | On Press | On Hits on one row (default Off), saved across reload, Reset All back to Off; Height, Spread and Density sliders below the pills default 100%, dim but adjustable while Off, persist across reload, Reset All back to 100%, Height 200% rises higher than 50%, Density 200% spawns more than 50%; Style Sparks | Notes | Emoji (default Sparks) sits between the pills and Height on one row, dims while Off, Emoji reveals the box pre-filled with 🎵✨🔥💖, custom ZWJ emoji parse as whole graphemes and persist across reload, an empty box falls back to the defaults, Notes and Emoji draw above a pressed key, letters typed in the Emoji box draw in the theme accent, Reset All back to Sparks and the default emojis; Off spawns nothing, On Press streams from the key's top center while held (MIDI and touch) and stops on release, switching to Off while held clears it, On Hits only on a correct song note and streams while that note is held",
      ui.sections === "play-colors,play-effects" && ui.legend === "Effects" && ui.labels === "Off|On Press|On Hits" && ui.checked === "off" && ui.border === "1px" && ui.oneRow
        && off.n === 0 && !off.run && saved && saved.mode === "press" && reloaded === "press"
        && slPress.labels === "Height|Spread|Density" && slPress.out === "100%|100%|100%" && slPress.below && slPress.dim === "1|1|1"
        && slOff.dim === "0.55|0.55|0.55" && slOff.enabled && slOffSet.out === "200%|100%|200%" && slOffSet.api === "200|200" && slOffSet.dim === "0.55|0.55|0.55"
        && slReload.out === "200%|100%|200%" && slReload.api === "200|200"
        && hi.rise > lo.rise * 1.5 && hi.peak > lo.peak * 1.5
        && press.n > 0 && press.run && press.o && Math.abs(press.o.x - rect.x) < 0.5 && Math.abs(press.o.y - rect.y) < 0.5
        && streams(pressHeld) && pressReleased.held === 0 && faded.n === 0 && !faded.run
        && streams(touchHeld) && touchReleased.held === 0 && touchFaded.n === 0 && !touchFaded.run
        && offHeld.held === 0 && offHeld.n === 0 && !offHeld.run
        && wrong.n === 0 && hit.n > 0 && hit.o && hit.o.note === want
        && streams(hitHeld) && hitReleased.held === 0 && hitFaded.n === 0 && !hitFaded.run
        && reset.mode === "off" && reset.saved && reset.saved.mode === "off" && reset.saved.height === 100 && reset.saved.density === 100 && reset.sl.out === "100%|100%|100%" && reset.st.checked === "sparks" && reset.st.hidden && reset.st.val === "🎵✨🔥💖" && reset.saved.style === "sparks" && reset.saved.emoji === "🎵✨🔥💖"
        && stDef.labels === "Sparks|Notes|Emoji" && stDef.checked === "sparks" && stDef.hidden && stDef.oneRow && stDef.between && stDef.dim === "1|-|1"
        && stOff.dim === "0.55|-|0.55"
        && stNotes.checked === "notes" && stNotes.hidden && stNotes.glyphs === "♪ ♫ ♬" && notesPx > 0
        && stEmoji.checked === "emoji" && !stEmoji.hidden && stEmoji.val === "🎵✨🔥💖" && stEmoji.glyphs === "🎵 ✨ 🔥 💖"
        && stTyped.glyphs === "🎹 ❤️‍🔥 🌟" && emojiPx > 0
        && letterCol.n > 0 && letterCol.avg[0] > letterCol.avg[2] + 40 && letterCol.avg[0] > 120
        && stReload.checked === "emoji" && !stReload.hidden && stReload.val === "🎹❤️\u200d🔥🌟" && stReload.glyphs === "🎹 ❤️‍🔥 🌟"
        && stCleared.val === "" && stCleared.glyphs === "🎵 ✨ 🔥 💖" && clearedPx > 0,
      JSON.stringify({ stDef, stOff, stNotes, notesPx, stEmoji, stTyped, emojiPx, stReload, stCleared, clearedPx, ui, off, saved, reloaded, slPress, slOff, slOffSet, slReload, hi, lo, press, rect, pressHeld, pressReleased, faded, touchHeld, touchReleased, touchFaded, offHeld, want, wrong, hit, hitHeld, hitReleased, hitFaded, reset }));
    await q.close();
  });

    // Key Fountain sustain matching: pedal-sustained keys keep streaming; the stream follows the selected sound's decay.
    await section("Key Fountain sustain", async () => {
      const q = await browser.newPage();
      const errs = [];
      q.on("pageerror", (e) => errs.push(String(e)));
      q.on("console", (m) => { if (m.type() === "error" && !ignoreConsoleError(m.text())) errs.push(m.text()); });
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "load" });
      await q.evaluate(() => { localStorage.removeItem("aplus.fountain.v1"); localStorage.removeItem("aplus.sound.v1"); });
      await q.reload({ waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain && window.__pfTest.sound);
      await q.evaluate(() => window.__pfTest.sound.ready());
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      await pause(500);
      const feed = (b) => q.evaluate((b) => window.__pfTest.feed(b), b);
      const held = () => q.evaluate(() => window.__pfTest.fountain.heldCount());
      const parts = () => q.evaluate(() => window.__pfTest.fountain.activeCount());
      const voice = (v) => q.evaluate((v) => { const el = document.querySelector('#play-voice input[value="' + v + '"]'); el.click(); return window.__pfTest.sound.voice(); }, v);
      await q.evaluate(() => window.__pfTest.fountain && document.querySelector('#play-fountain-mode input[value="press"]').click());
      await pause(60);
      const mode = await q.evaluate(() => window.__pfTest.fountain.mode());
      // a. pedal
      await voice("organ");
      await feed([0xB0, 64, 127]); await feed([0x90, 60, 100]); await pause(150);
      await feed([0x80, 60, 0]); await pause(400);
      const pedal = { heldAfterOff: await held(), parts: await parts(), sustained: await q.evaluate(() => window.__pfTest.getState().sustained) };
      await feed([0xB0, 64, 0]); await pause(60);
      pedal.heldAfterPedalUp = await held();
      await pause(900);
      pedal.faded = await parts();
      // b. decaying tone: Soft Piano held
      await voice("soft-piano");
      const lvl = await q.evaluate(() => [0.5, 2, 3, 3.5, 7.5].map((t) => Math.round(window.__pfTest.fountain.level(60, t) * 1000) / 1000));
      await feed([0x90, 62, 100]);
      const piano = [];
      for (const t of [500, 1500, 2500, 3200, 3600, 4500]) { await pause(t - (piano.length ? piano[piano.length - 1].t : 0)); piano.push({ t, held: await held(), n: await parts() }); }
      await feed([0x80, 62, 0]); await pause(800);
      // c. organ held past the same time
      await voice("organ");
      await feed([0x90, 64, 100]); await pause(4500);
      const organ = { held: await held(), n: await parts() };
      await feed([0x80, 64, 0]); await pause(60);
      organ.heldAfterUp = await held();
      await pause(900);
      // d. short sample 0.25 s
      const sv = await q.evaluate(async () => { const sr = 22050, b = new Float32Array(Math.round(0.25 * sr)); for (let i = 0; i < b.length; i++) b[i] = 0.5 * Math.sin(2 * Math.PI * 261.63 * i / sr); await window.__pfTest.sound.sample.loadPcm([b], sr); return { voice: window.__pfTest.sound.voice(), st: window.__pfTest.sound.sample.state() }; });
      const sampleRun = async (n) => { await feed([0x90, n, 100]); const out = []; for (const t of [60, 150, 300, 450]) { await pause(t - (out.length ? out[out.length - 1].t : 0)); out.push({ t, held: await held() }); } await feed([0x80, n, 0]); await pause(800); return out; };
      const s60 = await sampleRun(60);
      const s72 = await sampleRun(72);
      const rate72 = await q.evaluate(() => window.__pfTest.sound.sample.playbackRate(72));
      await q.evaluate(async () => { await window.__pfTest.sound.sample.clear(); });
      const ok = mode === "press" && pedal.heldAfterOff === 1 && pedal.parts > 0 && pedal.heldAfterPedalUp === 0 && pedal.faded === 0
        && piano.find((x) => x.t === 2500).held === 1 && piano.find((x) => x.t === 3600).held === 0
        && organ.held === 1 && organ.n > 0 && organ.heldAfterUp === 0
        && sv.voice === "sample" && s60[0].held === 1 && s60[3].held === 0 && s72[1].held === 0;
      check("fountain sustain: pedal down keeps a released MIDI key streaming (held 1) until the pedal lifts (held 0); Soft Piano held tapers and stops once its envelope falls below 0.03 (~3.3 s) while Organ held keeps streaming past 4.5 s until release; a 0.25 s sample stops streaming when it finishes, sooner an octave up (playbackRate 2)",
        ok, JSON.stringify({ mode, pedal, lvl, piano, organ, sv, s60, s72, rate72, errs }));
      await q.close();
    });

    // Key Fountain velocity: height scales with velocity (height only; burst count unchanged).
    await section("Key Fountain velocity", async () => {
      const q = await browser.newPage();
      const errs = [];
      q.on("pageerror", (e) => errs.push(String(e)));
      q.on("console", (m) => { if (m.type() === "error" && !ignoreConsoleError(m.text())) errs.push(m.text()); });
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "load" });
      await q.evaluate(() => { localStorage.removeItem("aplus.fountain.v1"); localStorage.removeItem("aplus.sound.v1"); });
      await q.reload({ waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      await pause(700);
      const feed = (b) => q.evaluate((b) => window.__pfTest.feed(b), b);
      await q.evaluate(() => { window.__pfTest.play.setSheet(true); window.__pfTest.play.sheetTab("sound"); });
      await pause(300);
      await q.evaluate(() => { const el = document.querySelector('#play-voice input[value="organ"]'); if (el) el.click(); });
      await q.evaluate(() => document.querySelector('#play-fountain-mode input[value="press"]').click());
      await pause(60);
      await q.evaluate(() => window.__pfTest.play.setSheet(false));
      await pause(400);
      const scale = await q.evaluate(() => [1, 20, 80, 100, 127, undefined].map((v) => Math.round(window.__pfTest.fountain.velScale(v) * 1000) / 1000));
      const trial = async (vel) => {
        const runs = [];
        for (let k = 0; k < 4; k++) {
          await feed([0x90, 60, vel]);
          const burst = await q.evaluate(() => { const up = window.__pfTest.fountain.parts().map((p) => -p.vy); return { n: up.length, avg: up.reduce((a, c) => a + c, 0) / (up.length || 1), max: Math.max(...up) }; });
          let peak = 0;
          for (let i = 0; i < 24; i++) {
            await pause(50);
            peak = Math.max(peak, await q.evaluate(() => { const F = window.__pfTest.fountain, o = F.origin(); return o ? Math.max(0, ...F.parts().map((p) => o.y - p.y)) : 0; }));
          }
          await feed([0x80, 60, 0]);
          await pause(1600);
          runs.push({ n: burst.n, avg: burst.avg, max: burst.max, peak });
        }
        const mean = (key) => Math.round(runs.reduce((a, r) => a + r[key], 0) / runs.length);
        return { vel, bursts: runs.map((r) => r.n).join(","), avgUp: mean("avg"), maxUp: mean("max"), peak: mean("peak") };
      };
      const v20 = await trial(20), v80 = await trial(80), v127 = await trial(127);
      const ok = scale.join(",") === "0.45,0.582,1,1.149,1.35,1" && [v20, v80, v127].every((t) => t.bursts === "11,11,11,11")
        && v20.avgUp < v80.avgUp && v80.avgUp < v127.avgUp && v20.maxUp < v80.maxUp && v80.maxUp < v127.maxUp
        && v20.peak < v80.peak && v80.peak < v127.peak && errs.length === 0;
      check("fountain velocity: height scale is 0.45 at vel 1, 0.582 at 20, 1 at 80 and when omitted (touch), 1.149 at 100, 1.35 at 127; MIDI vel 20 / 80 / 127 burst the same 11 sparks while average and max upward speed and peak height rise vel 20 < 80 < 127",
        ok, JSON.stringify({ scale, v20, v80, v127, errs }));
      await q.close();
    });

    // Key Fountain Spread slider: Height, Spread, Density order; 0% straight up, 200% twice as wide as 100%; persists; Reset All -> 100%.
    await section("Key Fountain spread", async () => {
      const q = await browser.newPage();
      const errs = [];
      q.on("pageerror", (e) => errs.push(String(e)));
      q.on("console", (m) => { if (m.type() === "error" && !ignoreConsoleError(m.text())) errs.push(m.text()); });
      await q.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await q.goto(URL, { waitUntil: "load" });
      await q.evaluate(() => { localStorage.removeItem("aplus.fountain.v1"); });
      await q.reload({ waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      await pause(700);
      const openDisplay = async () => { await q.evaluate(() => { window.__pfTest.play.setSheet(true); window.__pfTest.play.sheetTab("display"); }); await pause(300); };
      await openDisplay();
      const lay = await q.evaluate(() => {
        const col = (id) => { const el = document.getElementById(id), row = el.closest(".play-prop-row"); return [row.querySelector("label").getBoundingClientRect().x, el.getBoundingClientRect().x, row.querySelector("output").getBoundingClientRect().x].map((v) => Math.round(v)); };
        return { order: [...document.querySelectorAll("#play-effects .play-prop-row label")].map((l) => l.textContent.trim()), hue: col("play-hue"), spread: col("play-fountain-spread"),
          min: document.getElementById("play-fountain-spread").min, max: document.getElementById("play-fountain-spread").max, step: document.getElementById("play-fountain-spread").step,
          overflow: document.documentElement.scrollWidth > 390 };
      });
      await q.evaluate(() => document.querySelector('#play-fountain-mode input[value="press"]').click());
      const burst = {};
      for (const v of [0, 100, 200]) {
        await q.evaluate((v) => { const el = document.getElementById("play-fountain-spread"); el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); }, v);
        await q.evaluate(() => window.__pfTest.play.setSheet(false));
        await pause(300);
        let sum = 0, n = 0, zero = true, center = true;
        for (let k = 0; k < 6; k++) {
          const r = await q.evaluate(() => { window.__pfTest.feed([0x90, 60, 80]); const F = window.__pfTest.fountain, o = F.origin(), ps = F.parts();
            return { s: ps.reduce((a, p) => a + Math.abs(p.vx), 0), n: ps.length, zero: ps.every((p) => p.vx === 0), center: ps.every((p) => p.x === o.x) }; });
          sum += r.s; n += r.n; zero = zero && r.zero; center = center && r.center;
          await q.evaluate(() => window.__pfTest.feed([0x80, 60, 0]));
          await pause(1500);
        }
        burst[v] = { mean: +(sum / n).toFixed(2), zero, center };
        await openDisplay();
      }
      await q.evaluate(() => { const el = document.getElementById("play-fountain-spread"); el.value = 150; el.dispatchEvent(new Event("input", { bubbles: true })); });
      await q.reload({ waitUntil: "load" });
      await q.waitForFunction(() => window.__pfTest && window.__pfTest.fountain);
      await pause(600);
      const reloaded = await q.evaluate(() => window.__pfTest.fountain.spread());
      await openDisplay();
      await q.evaluate(() => document.getElementById("play-display-reset-all").click());
      const reset = await q.evaluate(() => [window.__pfTest.fountain.spread(), document.getElementById("play-fountain-spread").value]);
      const ratio = burst[100].mean ? burst[200].mean / burst[100].mean : 0;
      const ok = lay.order.join(",") === "Height,Spread,Density" && lay.hue.join() === lay.spread.join() && lay.min === "0" && lay.max === "200" && lay.step === "5" && !lay.overflow
        && burst[0].zero && burst[0].center && ratio > 1.6 && ratio < 2.4 && reloaded === 150 && reset.join() === "100,100" && errs.length === 0;
      check("fountain spread: sliders read Height, Spread, Density aligned with Hue (0-200 step 5); Spread 0% spawns every spark with vx 0 at the key center, 200% mean |vx| is ~2x 100%; 150% survives reload; Reset All returns 100%",
        ok, JSON.stringify({ lay, burst, ratio: +ratio.toFixed(2), reloaded, reset, errs }));
      await q.close();
    });
  // Songs catalog (files only).
  runSongsChecks(check, import.meta.url);

  check("no page JS errors", jsErrors.length === 0, jsErrors.join(" | "));

  results.screenshots = { portrait, landscape };
  results.layout = { portrait: portLay, landscape: landLay };
} catch (e) {
  results.ok = false;
  results.errors.push(String(e.stack || e));
  console.error(e);
} finally {
  await browser.close();
  if (server) server.close();
}

fs.writeFileSync(path.join(OUT_DIR, "results.json"), JSON.stringify(results, null, 2));
console.log("\n" + (results.ok ? "ALL CHECKS PASSED" : "SOME CHECKS FAILED") +
  "  (" + results.checks.filter((c) => c.pass).length + "/" + results.checks.length + ")");
process.exit(results.ok ? 0 : 1);
