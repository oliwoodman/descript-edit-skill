// Drives web.descript.com in the Chrome window opened by launch.sh, over CDP on port 9333.
// Every command connects, does one thing, prints what it saw and disconnects.
// Usage: node descript.mjs <command> [args]   (commands listed at the bottom)
import { scriptRows, tok, lcs, wordDiff, planCuts, draftRows } from './plan.mjs';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';

const b = await chromium.connectOverCDP('http://127.0.0.1:9333');
// Two chats can each finish a reel in its own window of this Chrome. DESCRIPT_PROJECT (the project id from the
// project link) picks the window; with it unset and more than one project open, nothing runs rather than guess.
const tabs = b.contexts()[0].pages().filter(x => x.url().includes('web.descript.com'));
const want = process.env.DESCRIPT_PROJECT;
const p = want ? tabs.find(x => x.url().includes(want)) : tabs.length === 1 ? tabs[0] : null;
if (!p) {
  console.log(want ? `no Descript tab open on ${want}` : tabs.length ? 'more than one Descript project open; set DESCRIPT_PROJECT to the project id' : 'no web.descript.com tab');
  for (const t of tabs) console.log('  open:', t.url());
  process.exit(1);
}
const wait = ms => p.waitForTimeout(ms);
const [cmd, ...args] = process.argv.slice(2);
// the project's frame width; every position below is written for a 2160 by 3840 frame and scaled by F, so a project that
// came in at 1080 by 1920 runs with DESCRIPT_FRAME_W=1080 in front (Liv's IMG_6048, 13 Nov 2026, where the 2160 zoom keys
// left the video at twice its size, centred on the frame's corner)
const FW = +(process.env.DESCRIPT_FRAME_W || 2160), F = FW / 2160, s = n => Math.round(n * F);
// the zooms' widths are the Script's, which is the frame's width for footage shot to the frame; a landscape take filled
// into a portrait frame runs wider than it (6827 for 3840 by 2160 filled to 2160 by 3840, the homepage film's reel,
// 24 Nov 2026), so DESCRIPT_SCRIPT_W scales the zoom widths alone while every position stays on the frame
const SW = +(process.env.DESCRIPT_SCRIPT_W || FW), zw = n => Math.round(n * SW / 2160);
// and a take whose subject sits off the middle of the crop has the Script moved sideways to centre them, so the zoom keys
// hold that centre with DESCRIPT_SCRIPT_X rather than snapping the picture back to the frame's middle (the same reel)
const SX = +(process.env.DESCRIPT_SCRIPT_X || 0) || null;
await p.evaluate(() => { for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el && el.scrollTop) el.scrollTop = 0; });
// never work on a playing timeline: positions and frames drift while it plays
if ((await p.locator('[data-testid="play-button"]').getAttribute('aria-label').catch(() => null)) === 'Pause') { await p.click('[data-testid="play-button"]'); await p.waitForTimeout(500); }

// "00:57.2 / 01:08.2" -> { now, total }
async function timecode() {
  const t = await p.evaluate(() => (document.body.innerText.replace(/\s+/g, ' ').match(/(\d?\d:\d\d) ?\. ?(\d) ?\/ ?(\d?\d:\d\d) ?\. ?(\d)/) || []).slice(1));
  return { now: `${t[0]}.${t[1]}`, total: `${t[2]}.${t[3]}` };
}
async function blocks() {
  return p.evaluate(() => [...document.querySelectorAll('[aria-label="Project Transcript"] [data-block=true]')].map(d => [d.getAttribute('data-block-key'), d.innerText]));
}
// ruler labels -> seconds-to-pixels
async function ruler() {
  return p.evaluate(() => {
    const tl = document.querySelector('[data-testid="timeline-zoom-control"]')?.getBoundingClientRect();
    const out = [];
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) {
      const t = n.textContent.trim();
      // tick labels are m:ss, m:ss.s or, zoomed right in on a short video, m:ss.ss; the playhead's own tag (00:33) sits on
      // the ruler too and is skipped
      if (!/^\d{1,2}:\d\d(\.\d{1,2})?$/.test(t)) continue;
      const r = n.parentElement.getBoundingClientRect();
      if (tl && r.y > tl.y + 15 && r.y < tl.y + 60 && r.x < 1230) out.push([t.split(':').reduce((a, x) => a * 60 + +x, 0), r.x + r.width / 2, r.y + r.height / 2]);
    }
    out.sort((a, c) => a[0] - c[0]);
    if (out.length < 2) return null;
    // the playhead's tag can pass the test above ("00:16" with the playhead at 16.8 reads as a tick for 16.0), and as the
    // first tick it put every word on that screen up to 0.46s early (326, 13 Nov 2026). So the scale is the median slope
    // of neighbouring ticks, the origin the median of what each tick says, and a tick more than 3 pixels off both is dropped
    const med = v => { const q = [...v].sort((a, c) => a - c); return q.length % 2 ? q[(q.length - 1) / 2] : (q[q.length / 2 - 1] + q[q.length / 2]) / 2; };
    const slopes = []; for (let i = 1; i < out.length; i++) if (out[i][0] > out[i - 1][0]) slopes.push((out[i][1] - out[i - 1][1]) / (out[i][0] - out[i - 1][0]));
    if (!slopes.length) return null;
    const pps0 = med(slopes), x00 = med(out.map(o => o[1] - o[0] * pps0));
    const ok = out.filter(o => Math.abs(o[1] - (x00 + o[0] * pps0)) <= 3);
    if (ok.length < 2) return null;
    const [a, c] = [ok[0], ok[ok.length - 1]];
    const pps = (c[1] - a[1]) / (c[0] - a[0]);
    return { pps, x0: a[1] - a[0] * pps, y: a[2], last: c[0] };
  });
}
// a wheel over the side panel at its end scrolls the whole page, which throws every later click out; put it back
async function unscrollPage() { await p.evaluate(() => { for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el && el.scrollTop) el.scrollTop = 0; }); }
async function zoom(dir, n) { await unscrollPage(); for (let i = 0; i < n; i++) { await p.getByRole('button', { name: dir === 'in' ? 'Zoom In' : 'Zoom Out' }).click(); await wait(250); } }
// one wheel does not reach 0:00 from deep in a long video zoomed in (a 30 minute talk at 150 pixels a second is 270,000
// pixels wide, and shortgaps started at 9:54), so it wheels until 0:00 is on screen
async function toStart() {
  for (let i = 0; i < 20; i++) {
    const r = await ruler(); await p.mouse.move(600, r ? r.y + 60 : 700); await p.mouse.wheel(-100000, 0); await wait(400);
    const q = await ruler(); if (q && q.x0 > 0) break;
  }
}
// zoom out until the whole composition is on screen, then scroll to 0
async function fit() {
  const total = (await timecode()).total.split(':').reduce((a, x) => a * 60 + +x, 0);
  for (let i = 0; i < 12; i++) {
    await toStart();
    const r = await ruler();
    if (r && r.x0 + total * r.pps < 1215) return r;
    await zoom('out', 1);
  }
  return ruler();
}
async function seek(sec) { const r = await ruler(); await p.mouse.click(r.x0 + sec * r.pps, r.y); await wait(500); return timecode(); }
async function clips() {
  // Descript marked a clip timeline-clip-<id> until 9 Oct 2026, then timeline-clip with the id in data-tau-id; both are read
  return p.evaluate(() => [...document.querySelectorAll('[data-testid^="timeline-clip"]')].map(e => { const r = e.getBoundingClientRect(); return { id: e.getAttribute('data-tau-id') || e.getAttribute('data-testid').replace('timeline-clip-', ''), x: +r.x.toFixed(1), w: +r.width.toFixed(1), y: Math.round(r.y), name: e.textContent.trim().slice(0, 30) }; }));
}
// a video over about ten minutes draws its word bar only near the view and fills the rest with placeholder chips
// reading "9m17.25s", which parseFloat took as a 9 second gap and --delete would have cut (part 7, 3 Nov 2026), so a chip
// in minutes is never a gap
async function gaps() {
  return p.evaluate(() => [...document.querySelectorAll('.Wordbar__FullGap')].filter(e => !/m/.test(e.querySelector('.Wordbar__FullGap__TimeIndicator')?.textContent || '')).map(e => { const r = e.getBoundingClientRect(); return { s: parseFloat(e.querySelector('.Wordbar__FullGap__TimeIndicator')?.textContent), x: r.x + r.width / 2, y: r.y + r.height / 2 }; }));
}
async function panel(name) {
  // the rail button carries data-selected="true" while its panel is open; clicking an open one closes it
  const btn = p.locator('button[data-selected]').filter({ hasText: new RegExp(`^${name}$`) }).last();
  if ((await btn.getAttribute('data-selected')) !== 'true') { await btn.click(); await wait(1000); }
}
// a timeline clip is only safe to grab when its row is above the script track; below it you grab the script
// layer rows scrolled out of the pane are not in the page, and a short clip zoomed out renders as a marker with no id;
// scroll the layer pane top to bottom until the clip appears
async function findClip(id) {
  const el = p.locator(`[data-testid="timeline-clip-${id}"], [data-testid="timeline-clip"][data-tau-id="${id}"]`);
  for (let i = 0; i < 30 && !(await el.count()); i++) {
    await p.evaluate(i => { const s = document.querySelector('[data-testid="timeline-pin-area"]'); if (s) s.scrollTop = i * 40; }, i);
    await wait(150);
  }
  return (await el.count()) > 0;
}
async function safeBox(id) {
  const el = p.locator(`[data-testid="timeline-clip-${id}"], [data-testid="timeline-clip"][data-tau-id="${id}"]`);
  if (!(await findClip(id))) { console.log(`no clip ${id} on screen; zoom in or scroll to it`); process.exit(1); }
  // bring the clip's row into the visible layer pane (vertical scroll only; the timeline's horizontal position is left alone)
  await p.evaluate(id => { const pane = document.querySelector('[data-testid="timeline-pin-area"]'); const e = document.querySelector(`[data-testid="timeline-clip-${id}"], [data-testid="timeline-clip"][data-tau-id="${id}"]`); if (!pane || !e) return; const a = pane.getBoundingClientRect(), c = e.getBoundingClientRect(); if (c.y < a.y + 5 || c.y + c.height > a.y + a.height - 5) pane.scrollTop += c.y - a.y - (a.height - c.height) / 2; }, id);
  await wait(300);
  // no scrollIntoView: it scrolls the timeline smoothly, and a ruler read mid-scroll puts the clip seconds out
  let r = await el.boundingBox();
  for (let i = 0; i < 10; i++) { await wait(200); const r2 = await el.boundingBox(); if (Math.abs(r2.x - r.x) < 0.1 && Math.abs(r2.y - r.y) < 0.1) break; r = r2; }
  const top = await p.evaluate(() => document.querySelector('.Timeline__MainScript').getBoundingClientRect().y);
  if (!r || r.y + 12 >= top - 2) { console.log(`REFUSE: clip ${id} sits under the script track; make the layer pane taller (drag the divider above the script down)`); process.exit(1); }
  return r;
}
// a clip's start in seconds, measured zoomed in where a pixel is about 5ms (zoomed out a pixel is 60ms)
async function measure(id, near) {
  await fit(); let r = await ruler(), approx = near === undefined ? 0 : +near;
  if (await findClip(id)) { const c = await safeBox(id); r = await ruler(); approx = (c.x - 2 - r.x0) / r.pps; }
  await zoom('in', 4); await toStart(); r = await ruler();
  await p.mouse.move(600, r.y + 60); await p.mouse.wheel(Math.max(0, r.x0 + approx * r.pps - 600), 0); await wait(800);
  const c = await safeBox(id); r = await ruler();
  return (c.x - 2 - r.x0) / r.pps;
}

// the value in a Properties field, read from the input on the same row as its label
async function readField(label) {
  return p.evaluate(l => {
    const lab = [...document.querySelectorAll('div,span,label')].find(e => e.children.length === 0 && e.textContent.trim() === l && e.getBoundingClientRect().x > 1235 && e.getBoundingClientRect().y > 90);
    if (!lab) return null; const r = lab.getBoundingClientRect();
    const inp = [...document.querySelectorAll('input')].map(i => [i, i.getBoundingClientRect()]).filter(([i, q]) => Math.abs(q.y + q.height / 2 - (r.y + r.height / 2)) < 12 && q.x > r.x && q.x < r.x + 160).sort((a, z) => a[1].x - z[1].x)[0];
    return inp ? inp[0].value : null;
  }, label);
}
// set a field typed as m:ss.s (the zoom popup's Start and End), found by label
async function timeField(label, sec) {
  const pos = await p.evaluate(l => { const lab = [...document.querySelectorAll('div,span,label')].filter(e => e.children.length === 0 && e.textContent.trim() === l && e.getBoundingClientRect().x > 1100).pop(); if (!lab) return null; const r = lab.getBoundingClientRect(); return [r.y + r.height / 2]; }, label);
  if (!pos) throw new Error('no ' + label);
  const m = Math.floor(sec / 60), ss = (sec - m * 60).toFixed(1).padStart(4, '0');
  await p.mouse.click(1510, pos[0]); await p.keyboard.press('Meta+a'); await p.keyboard.type(`${m}:${ss}`); await p.keyboard.press('Enter'); await wait(700);
}
// a panel section's heading position (Animation, Audio, Size and position), scrolling the panel to find it
async function heading(name) {
  for (const dy of [0, 3000, -6000]) {
    if (dy) { await p.mouse.move(1372, 500); await p.mouse.wheel(0, dy); await wait(500); await unscrollPage(); }
    const r = await p.evaluate(n => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim() === n && e.getBoundingClientRect().x > 1235 && e.getBoundingClientRect().x < 1300); if (!e) return null; const q = e.getBoundingClientRect(); return q.y > 60 && q.y < 880 ? { x: q.x, y: q.y + q.height / 2 } : null; }, name);
    if (r) return r;
  }
  throw new Error('no heading ' + name);
}
async function clickText(text, { exact = true, minX = 0, last = false } = {}) {
  const loc = p.getByText(text, { exact });
  const n = await loc.count();
  for (let i = 0; i < n; i++) { const k = last ? n - 1 - i : i; const r = await loc.nth(k).boundingBox(); if (r && r.x >= minX && r.width > 0) { await p.mouse.click(r.x + r.width / 2, r.y + r.height / 2); await wait(700); return true; } }
  throw new Error('no text ' + text);
}
// a text layer's track on the timeline (the cover line, the captions), found by its label
async function textTrack(label) {
  return p.evaluate(l => { const e = [...document.querySelectorAll('[data-testid="timeline-track"]')].find(t => t.textContent.includes(l)); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; }, label);
}
function zoomKeyframeY() {
  // the zoom's keyframe diamonds sit on the line between the script's word chips and its waveform
  return p.evaluate(() => { const w = [...document.querySelectorAll('[class*="Wordbar__Word"]')].map(e => e.getBoundingClientRect()).filter(r => r.height > 8)[0]; return w ? w.y + w.height + 1 : null; });
}
// zoom the timeline in and scroll so <sec> sits mid-screen; returns the ruler
async function focus(sec) {
  await fit(); await zoom('in', 4); await toStart(); let r = await ruler();
  await p.mouse.move(600, r.y + 60); await p.mouse.wheel(Math.max(0, r.x0 + sec * r.pps - 600), 0); await wait(700);
  // under load the timeline is still scrolling when the ruler is read, and a click then lands 0.1s off and takes the
  // next diamond (IMG_6003, 8 Nov 2026), so wait for two readings that agree
  r = await ruler();
  for (let i = 0; i < 10; i++) { await wait(300); const n = await ruler(); if (n && r && Math.abs(n.x0 - r.x0) < 0.5) return n; r = n; }
  return r;
}
// select a layer by its name in the Scene's Layers list (Script, Bold: Two words, the cover line's text)
// alt: a pattern the selected title may match instead, for a layer Descript names after its source file
async function selectLayer(name, alt) {
  const ok = t => String(t).startsWith(name.slice(0, 10)) || (alt && alt.test(String(t)));
  await panel('Properties');
  if (ok(await selectedTitle())) return;
  await p.keyboard.press('Escape'); await wait(200);
  // the preview pane's right margin clears the selection to the Scene; its left side did until a portrait copy of a
  // landscape take, where the video filled to height runs wider than the frame and a click there selects it (24 Nov 2026)
  const c = await p.evaluate(() => { const c = [...document.querySelectorAll('canvas')].map(c => c.getBoundingClientRect()).filter(r => r.width > 100 && r.x > 700 && r.y < 600).sort((a, z) => z.width * z.height - a.width * a.height)[0]; return { x: 1216, y: c.y + c.height / 2 }; });
  await p.mouse.click(c.x, c.y); await wait(500);
  const lh = await heading('Layers');
  const sy = await p.evaluate(([y, n]) => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim().startsWith(n) && e.getBoundingClientRect().x > 1235 && e.getBoundingClientRect().y > y); if (!e) return null; e.scrollIntoView({ block: 'center' }); for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el) el.scrollTop = 0; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }, [lh.y, name]);
  if (!sy) throw new Error('no layer ' + name + ' in the Layers list');
  await p.mouse.click(sy[0], sy[1]); await wait(900);
  const t = await selectedTitle(); if (!ok(t)) throw new Error(name + ' not selected: ' + t);
}
// the script clip can show as "Script" or as its iPhone source file (IMG_5748.MOV on Liv's second reel, 18 Oct 2026)
const selectScript = () => selectLayer('Script', /^IMG_\d+\.(MOV|MP4)$/i);
// every transcript block's raw text, scrolling each into view so none is a skeleton
async function fullTranscript() {
  const keys = await p.evaluate(() => [...document.querySelectorAll('[aria-label="Project Transcript"] [data-block=true]')].map(d => d.getAttribute('data-block-key')));
  const out = [];
  for (const k of keys) {
    await p.evaluate(k => document.querySelector(`[data-block=true][data-block-key="${k}"]`)?.scrollIntoView({ block: 'center' }), k); await wait(250);
    const t = await p.evaluate(k => [...document.querySelector(`[data-block=true][data-block-key="${k}"]`).querySelectorAll('[data-text=true]')].map(s => s.textContent).join(''), k);
    out.push([k, t]);
  }
  return out;
}
// delete from block-local offset A to block-local offset B (offsets into the block's data-text)
async function cutAt(kA, oA, kB, oB) {
  for (const k of [kA, kB, kA]) { await p.evaluate(k => document.querySelector(`[data-block=true][data-block-key="${k}"]`)?.scrollIntoView({ block: 'center' }), k); await wait(500); }
  const sel = await p.evaluate(([kA, oA, kB, oB]) => {
    function pos(key, i) { const nodes = [...document.querySelector(`[data-block=true][data-block-key="${key}"]`).querySelectorAll('[data-text=true]')].map(s => s.firstChild).filter(Boolean); let acc = 0; for (const n of nodes) { if (i <= acc + n.textContent.length) return [n, i - acc]; acc += n.textContent.length; } const n = nodes[nodes.length - 1]; return [n, n.textContent.length]; }
    const [na, a] = pos(kA, oA), [nb, bb] = pos(kB, oB);
    document.querySelector('[aria-label="Project Transcript"]').focus();
    window.getSelection().setBaseAndExtent(na, a, nb, bb); document.dispatchEvent(new Event('selectionchange'));
    return window.getSelection().toString();
  }, [kA, +oA, kB, +oB]);
  await wait(400); await p.keyboard.press('Backspace'); await wait(1500);
  return sel;
}

async function drag(x1, y1, x2, y2) {
  await p.mouse.move(x1, y1); await wait(150); await p.mouse.down(); await wait(300);
  await p.mouse.move(x1 - 8, y1 + 4, { steps: 5 }); await wait(200);
  for (let i = 1; i <= 30; i++) { await p.mouse.move(x1 + (x2 - x1) * i / 30, y1 + (y2 - y1) * i / 30); await wait(20); }
  await wait(500); await p.mouse.up(); await wait(1500);
}
async function selectedTitle() {
  return p.evaluate(() => { for (const e of document.querySelectorAll('div,span')) { const r = e.getBoundingClientRect(); if (r.x > 1270 && r.x < 1300 && r.y > 55 && r.y < 90 && e.children.length === 0) return e.textContent; } });
}
async function field(label, val) {
  const pos = await p.evaluate(l => { for (const e of document.querySelectorAll('div,span,label')) { if (e.children.length === 0 && e.textContent.trim() === l) { const r = e.getBoundingClientRect(); if (r.x > 1235 && r.y > 90) return [r.x + 40, r.y + r.height / 2]; } } return null; }, label);
  if (!pos) throw new Error('no field ' + label);
  await p.mouse.dblclick(pos[0], pos[1]); await p.keyboard.press('Meta+a'); await p.keyboard.type(String(val)); await p.keyboard.press('Enter'); await wait(600);
}

// zoom helpers shared by zoomhook and punch: a Zoom and pan added with the playhead at <clear>, which must sit outside every
// existing zoom, since a zoom added inside another replaces it; key() selects the diamond at <sec> and sets its width centred
const addZoom = async (from, to, easing, clear) => {
    await fit(); await seek(+clear);
    await selectScript(); await heading('Animation');
    await p.getByRole('button', { name: 'Add animation' }).last().click(); await wait(800);
    await p.getByRole('menuitem', { name: 'Zoom and pan' }).first().click(); await wait(1500);
    await p.getByRole('button', { name: 'Animation settings' }).last().click(); await wait(900);
    await timeField('End', to); await timeField('Start', from); await timeField('End', to);
    // Descript remembers the last easing picked, so a second zoom in one run can open already on None and show no
    // "Natural" to click (IMG_6088, 20 Nov 2026, punch stopped half made); the read-back below shows what it holds
    if (easing) {
      const shown = await p.evaluate(() => [...document.querySelectorAll('[role=dialog],[data-radix-popper-content-wrapper]')].map(x => (x.innerText.match(/Easing\s*\n?\s*(\S+)/) || [])[1]).find(Boolean));
      if (shown !== easing) {
        await clickText('Natural', { minX: 1340, last: true }); await wait(700);
        await p.locator('[role=option],[role=menuitem],[role=menuitemradio]').filter({ hasText: new RegExp(`^${easing}$`) }).first().click(); await wait(700);
      }
    }
    const v = await p.evaluate(() => [...document.querySelectorAll('[role=dialog],[data-radix-popper-content-wrapper]')].map(x => [...x.querySelectorAll('input')].map(i => i.value).join(' to ') + ' ' + (x.innerText.match(/Easing\s*\n?\s*(\S+)/) || [])[1]).join(' / '));
    await p.getByRole('button', { name: 'Close panel' }).last().click().catch(() => {}); await wait(500);
    console.log('zoom', from, 'to', to, '|', v);
  };
  // a keyframe is selected when the size fields are editable and underlined; between keyframes they are greyed
const onKey = () => p.evaluate(() => { const lab = [...document.querySelectorAll('div')].find(e => e.children.length === 0 && e.textContent.trim() === 'W' && e.getBoundingClientRect().x > 1235); if (!lab) return false; const ly = lab.getBoundingClientRect().y; const i = [...document.querySelectorAll('input')].find(i => Math.abs(i.getBoundingClientRect().y - ly) < 14 && i.getBoundingClientRect().x > 1235); return !!i && !i.disabled && getComputedStyle(i).textDecorationLine.includes('underline'); });
const key = async (sec, w) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await focus(sec); const y = await zoomKeyframeY();
      // click the diamond itself, the one nearest where the ruler puts <sec>, since the ruler's own x can run 30 pixels out
      const want = r.x0 + sec * r.pps;
      const hit = await p.evaluate(want => [...document.querySelectorAll('[class*="TimelineAnimationControl"]')].filter(e => !e.dataset.testid).map(e => e.getBoundingClientRect()).filter(q => q.width > 8 && q.width < 24 && q.height > 8 && q.height < 24).map(q => [q.x + q.width / 2, q.y + q.height / 2]).sort((a, c) => Math.abs(a[0] - want) - Math.abs(c[0] - want))[0] || null, want);
      await p.mouse.click(hit ? hit[0] : want, hit ? hit[1] : y); await wait(800); await panel('Properties');
      let now = (await timecode()).now.split(':').reduce((m, x) => m * 60 + +x, 0);
      // a first click on a diamond of a zoom that is not the selected one only selects that zoom, so it takes a second
      // the timecode shows tenths rounded down, so a diamond at 6.3 can read 6.2 and the next one along reads above it
      const onTime = () => sec - now > -0.04 && sec - now < 0.12;
      if (!onTime()) {
        const again = await p.evaluate(want => [...document.querySelectorAll('[class*="TimelineAnimationControl"]')].filter(e => !e.dataset.testid).map(e => e.getBoundingClientRect()).filter(q => q.width > 8 && q.width < 24 && q.height > 8 && q.height < 24).map(q => [q.x + q.width / 2, q.y + q.height / 2]).sort((a, c) => Math.abs(a[0] - want) - Math.abs(c[0] - want))[0] || null, want);
        await p.mouse.click(again ? again[0] : want, again ? again[1] : y); await wait(800);
        now = (await timecode()).now.split(':').reduce((m, x) => m * 60 + +x, 0);
      }
      if (await onKey() && onTime()) {
        // with many zooms the Animation list pushes Size and position off the top of the panel, where field() cannot reach it
      await p.evaluate(() => { const lab = [...document.querySelectorAll('div,span,label')].find(e => e.children.length === 0 && e.textContent.trim() === 'W' && e.getBoundingClientRect().x > 1235); lab?.scrollIntoView({ block: 'center' }); for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el) el.scrollTop = 0; }); await wait(400);
      if (w) { await field('W', w); await field('X', SX ?? s(1080)); await field('Y', s(1920)); }
        return `${await readField('W')} at ${await readField('X')},${await readField('Y')}`;
      }
    }
    await p.screenshot({ path: 'keyfail.png' });
  throw new Error('could not select the keyframe at ' + sec + ' (keyfail.png shows where it looked)');
  };

const commands = {
  // timecode, duration and the transcript, one block a line
  async state() { console.log(await timecode()); for (const [k, t] of await blocks()) console.log(k, JSON.stringify(t.replace(/\s*\u{1F4CD}\s*/gu, " ").trim())); },
  async shot(out = 'shot.png') { await p.screenshot({ path: out }); console.log(out); },
  // the canvas alone, at the given seconds: node descript.mjs frames 2 27.5 54.6
  async frames(...ts) {
    await fit();
    for (const t of ts) {
      await seek(+t); await wait(2000);
      const box = await p.evaluate(() => { const c = [...document.querySelectorAll('canvas')].map(c => c.getBoundingClientRect()).filter(r => r.width > 100 && r.x > 700 && r.y < 600).sort((a, z) => z.width * z.height - a.width * a.height)[0]; return c && { x: c.x, y: c.y, width: c.width, height: c.height }; });
      await p.screenshot({ path: `frame-${t}.png`, clip: box }); console.log(`frame-${t}.png`, (await timecode()).now);
    }
  },
  // delete transcript text from a point in block A to a point in block B.
  // node descript.mjs cut <keyA> "<textA>" before|after <keyB> "<textB>" before|after [--dry]
  // "^" and "$" mean the start and end of a block. Blocks off screen render as skeletons, so each is scrolled into view first.
  async cut(kA, sA, mA, kB, sB, mB, dry) {
    for (const k of [kA, kB, kA]) { await p.evaluate(k => document.querySelector(`[data-block=true][data-block-key="${k}"]`)?.scrollIntoView({ block: 'center' }), k); await wait(600); }
    const sel = await p.evaluate(([kA, sA, mA, kB, sB, mB]) => {
      function pos(key, str, mode) {
        const blk = document.querySelector(`[data-block=true][data-block-key="${key}"]`);
        const nodes = [...blk.querySelectorAll('[data-text=true]')].map(s => s.firstChild).filter(Boolean);
        const full = nodes.map(n => n.textContent).join('');
        let i = str === '^' ? 0 : str === '$' ? full.length : full.indexOf(str);
        if (i < 0) throw new Error(`"${str}" not in ${key}`);
        if (mode === 'after' && str !== '^' && str !== '$') i += str.length;
        let acc = 0; for (const n of nodes) { if (i <= acc + n.textContent.length) return [n, i - acc]; acc += n.textContent.length; }
      }
      const [na, oa] = pos(kA, sA, mA), [nb, ob] = pos(kB, sB, mB);
      document.querySelector('[aria-label="Project Transcript"]').focus();
      window.getSelection().setBaseAndExtent(na, oa, nb, ob);
      document.dispatchEvent(new Event('selectionchange'));
      return window.getSelection().toString();
    }, [kA, sA, mA, kB, sB, mB]);
    console.log('selected', JSON.stringify(sel), (await timecode()).total);
    if (dry === '--dry') return;
    await wait(400); await p.keyboard.press('Backspace'); await wait(1500);
    console.log('after', (await timecode()).total);
  },
  // list every silence gap; with --delete, remove each one of at least <min> seconds.
  // Fits the whole timeline on screen first, because gaps off screen are not in the page and get missed.
  // --skip 10.12[,8.6] keeps the named gaps, for a stretch after the last transcribed line that may hold an unheard
  // take (the sign-off), which the skill says is kept and flagged rather than cut (279, 19 Oct 2026)
  async gaps(min = '1', del, skipFlag, skipVals) {
    await fit();
    console.log('gaps', JSON.stringify((await gaps()).map(g => g.s)));
    if (del !== '--delete') return;
    const keep = skipFlag === '--skip' && skipVals ? skipVals.split(',').map(Number) : [];
    // a chip can hold words whose timing Descript has stretched over the pause (the trailer, 16 Oct 2026: a cut inside
    // "start this completely for free" left "for free" spread over 4.7s, and deleting the chip took the words), so the
    // words are read before and after, and a deletion that took any is undone with the Undo button and skipped
    // compared without punctuation, since a delete can re-render "'Cause" as "' Cause" and lose nothing (273)
    const words = async () => (await blocks()).map(b => b[1]).join(' ').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
    // a gap that held words is skipped by its place in the order, not its length, since two gaps can share a length
    // (273, two of 13.8s, 22 Oct 2026), and the words it took are printed
    const skipN = [];
    for (let i = 0; i < 60; i++) {
      const all = (await gaps()).filter(g => !keep.includes(g.s));
      const n = all.findIndex((g, k) => g.s >= +min && !skipN.includes(k));
      if (n < 0) break;
      const g = all[n];
      const before = await words();
      await p.mouse.click(g.x, g.y); await wait(400); await p.keyboard.press('Backspace'); await wait(1200);
      const after = await words();
      if (after !== before) {
        const A = before.split(' '), B = after.split(' '); let a = 0, z = 0;
        while (a < A.length && A[a] === B[a]) a++;
        while (z < A.length - a && z < B.length - a && A[A.length - 1 - z] === B[B.length - 1 - z]) z++;
        await p.evaluate(() => document.activeElement?.blur()); await p.locator('button[aria-label^="Undo"]').first().click(); await wait(2200);
        console.log('NOT a pause, it held words; undone', g.s, (await words()) === before ? 'restored' : 'CHECK THE TRANSCRIPT', '| took', JSON.stringify(A.slice(a, A.length - z).join(' ')), 'left', JSON.stringify(B.slice(a, B.length - z).join(' ')));
        skipN.push(n); await fit(); continue;
      }
      console.log('deleted', g.s, '->', (await timecode()).total);
      await fit();
    }
    console.log('left', JSON.stringify((await gaps()).map(g => g.s)));
  },
  // end the cut at <sec> by dragging the script's last clip's right edge in, zoomed in: node descript.mjs tail 60.45
  // The mouse is released in a finally, because a drag that threw with it held took the whole last clip off (311).
  // It only ever shortens, and it prints the total before and after so `check` can be read against it
  async tail(sec) {
    const end = +sec, total = (await timecode()).total.split(':').reduce((a, x) => a * 60 + +x, 0);
    if (!(end < total)) { console.log('REFUSE: the cut already ends at', total); return; }
    const r = await focus(end);
    const last = p.locator('[data-testid="timeline-tau"][class*="IsLast"]');
    if ((await last.count()) !== 1) { console.log('REFUSE: found', await last.count(), 'last script clips on screen'); return; }
    const c = await last.boundingBox();
    const startSec = (c.x - r.x0) / r.pps, edgeSec = (c.x + c.width - r.x0) / r.pps;
    if (end < startSec + 0.3) { console.log('REFUSE:', end, 'is before the last clip starts at', startSec.toFixed(2)); return; }
    await p.mouse.move(c.x + c.width - 30, c.y + c.height / 2); await wait(500);
    // the handle is not a child of its clip, so it is found by where it sits, on the clip's right edge
    const h = await p.evaluate(([right, top]) => { const e = [...document.querySelectorAll('[class*="HandleRight"]')].find(e => { const q = e.getBoundingClientRect(); return Math.abs(q.x + q.width - right) < 4 && Math.abs(q.y - top) < 6; }); if (!e) return null; const q = e.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; }, [c.x + c.width, c.y]);
    if (!h) { console.log('REFUSE: the last clip shows no HandleRight; check the selector (317)'); return; }
    const x2 = h.x - (edgeSec - end) * r.pps;
    try {
      await p.mouse.move(h.x, h.y); await wait(200); await p.mouse.down(); await wait(300);
      for (let i = 1; i <= 30; i++) { await p.mouse.move(h.x + (x2 - h.x) * i / 30, h.y); await wait(20); }
      await wait(500);
    } finally { await p.mouse.up(); }
    await wait(1500);
    console.log('edge was at', edgeSec.toFixed(2), 'total', total, '->', (await timecode()).total);
  },
  // take a pause off the end of the script clip that ends at <edge> by dragging its right edge in <seconds>, which pulls
  // everything after it earlier: node descript.mjs trimend 8.23 1.15
  // For a last word Descript has stretched over a look at the notes, where no gap chip is drawn and deleting the word
  // would take its sound (331, 16 Nov 2026, "deal" ran 1.5 seconds). `edges` shows where the sound stops; leave about
  // 0.15 seconds after it. The word can drop off the transcript, and `correct` on the word before puts it back
  async trimend(edge, sec) {
    const e = +edge, cut = +sec;
    // a negative <sec> drags the edge out instead, bringing back source after the clip's end, such as a second take of
    // the opening recorded for another cut (the homepage film's "my page" line for its Instagram copy, 24 Nov 2026)
    if (!(cut !== 0 && cut > -3 && cut < 3)) { console.log('REFUSE: trimend takes -3 to 3 seconds, not 0'); return; }
    const before = (await timecode()).total;
    const r = await focus(e);
    const c = await p.evaluate(x => { const q = [...document.querySelectorAll('[data-testid="timeline-tau"]')].map(t => t.getBoundingClientRect()).find(q => Math.abs(q.x + q.width - x) < 4); return q && { x: q.x, y: q.y, w: q.width, h: q.height }; }, r.x0 + e * r.pps);
    if (!c) {
      const ends = await p.evaluate(() => [...document.querySelectorAll('[data-testid="timeline-tau"]')].map(t => { const q = t.getBoundingClientRect(); return q.x + q.width; }));
      console.log('REFUSE: no script clip ends at', e, '| clip ends on screen:', ends.filter(x => x > 0 && x < 1230).map(x => ((x - r.x0) / r.pps).toFixed(2)).join(', ')); return;
    }
    if (cut > 0 && c.w / r.pps < cut + 0.3) { console.log('REFUSE: the clip on screen is only', (c.w / r.pps).toFixed(2), 'seconds long'); return; }
    await p.mouse.move(c.x + c.w - 30, c.y + c.h / 2); await wait(500);
    const h = await p.evaluate(([right, top]) => { const e = [...document.querySelectorAll('[class*="HandleRight"]')].find(e => { const q = e.getBoundingClientRect(); return Math.abs(q.x + q.width - right) < 4 && Math.abs(q.y - top) < 6; }); if (!e) return null; const q = e.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; }, [c.x + c.w, c.y]);
    if (!h) { console.log('REFUSE: the clip shows no HandleRight; check the selector'); return; }
    const x2 = h.x - cut * r.pps;
    try {
      await p.mouse.move(h.x, h.y); await wait(200); await p.mouse.down(); await wait(300);
      for (let i = 1; i <= 30; i++) { await p.mouse.move(h.x + (x2 - h.x) * i / 30, h.y); await wait(20); }
      await wait(500);
    } finally { await p.mouse.up(); }
    await wait(1500);
    console.log('trimend', e, (cut > 0 ? '-' + cut : '+' + -cut), 'total', before, '->', (await timecode()).total);
  },
  // take a silence out of the middle of a line, which no gap pass sees because Descript stretches the word before it over
  // the pause: split the script at <from> and at <to> and delete the piece between (336, 23 Nov 2026, 1.6 seconds between
  // "using AI," and "so follow along" in the sign-off). Times from `silences`, about 0.12 seconds inside each end of the
  // silence so no sound goes. The word stretched over the piece drops off the transcript, and `correct` on the word before
  // puts it back; `silences` and `transcript` straight after are the check. node descript.mjs snip 62.35 63.7
  async snip(from, to) {
    const a = +from, z = +to;
    if (!(z > a && z - a < 4)) { console.log('REFUSE: snip takes a stretch under 4 seconds'); return; }
    const before = (await timecode()).total;
    const clipAt = (sec, r) => p.evaluate(x => { const q = [...document.querySelectorAll('[data-testid="timeline-tau"]')].map(t => t.getBoundingClientRect()).find(q => q.x < x - 3 && q.x + q.width > x + 3); return q && { y: q.y + q.height / 2 }; }, r.x0 + sec * r.pps);
    let r = await focus((a + z) / 2);
    for (const sec of [z, a]) {
      r = await ruler();
      const x = r.x0 + sec * r.pps; if (x < 10 || x > 1220) { console.log('REFUSE:', sec, 'is off screen at this zoom'); return; }
      const c = await clipAt(sec, r); if (!c) { console.log('REFUSE: no script clip runs through', sec, '(too near a clip edge?)'); return; }
      await p.mouse.click(x, c.y); await wait(600);
      const now = (await timecode()).now.split(':').reduce((m, v) => m * 60 + +v, 0);
      if (Math.abs(now - sec) > 0.11) { console.log('REFUSE: the playhead went to', now, 'not', sec); return; }
      await p.locator('[data-testid="split-timeline-button"]').click(); await wait(900);
    }
    r = await ruler();
    const mid = r.x0 + ((a + z) / 2) * r.pps;
    const piece = await p.evaluate(x => { const q = [...document.querySelectorAll('[data-testid="timeline-tau"]')].map(t => t.getBoundingClientRect()).find(q => q.x <= x && q.x + q.width >= x); return q && { x: q.x, w: q.width, y: q.y + q.height / 2 }; }, mid);
    if (!piece) { console.log('REFUSE: no piece under the middle after the splits; check with segments'); return; }
    const len = piece.w / r.pps;
    if (Math.abs(len - (z - a)) > 0.12) { console.log('REFUSE: the piece between the splits is', len.toFixed(2), 's, not', (z - a).toFixed(2), '; nothing deleted, undo the splits with the Undo button'); return; }
    await p.mouse.click(mid, piece.y, { button: 'right' }); await wait(700);
    const del = p.locator('[role=menuitem]').filter({ hasText: /^Delete$/ }).first();
    if (!(await del.count())) { await p.keyboard.press('Escape'); console.log('REFUSE: no Delete in the menu; the splits are in, undo them with the Undo button'); return; }
    await del.click(); await wait(1500);
    console.log('snip', a, 'to', z, `(${len.toFixed(2)}s)`, 'total', before, '->', (await timecode()).total);
  },
  // give back the start of the script clip that begins at <edge> by dragging its left edge out <seconds>, which reveals the
  // source media before it and pushes everything after it later: node descript.mjs lead 14.39 0.2
  // The gap passes cut to Descript's word timings, which sit tight on a line's first sound, so a line after a long pause
  // can lose its opening consonant (IMG_6078, 15 Nov 2026, six lines, Oli: "get some of the words back in"). Run the
  // latest edge first, so the earlier ones stay put; `edges` shows which edges start on full speech
  async lead(edge, sec) {
    const e = +edge, add = +sec;
    // a negative <sec> drags the edge in instead, taking out silence after a line's start that `silences` reports as a lead
    if (!(add !== 0 && add > -1 && add < 1)) { console.log('REFUSE: lead takes -1 to 1 seconds, not 0'); return; }
    const before = (await timecode()).total;
    const r = await focus(e);
    const c = await p.evaluate(x => { const q = [...document.querySelectorAll('[data-testid="timeline-tau"]')].map(t => t.getBoundingClientRect()).find(q => Math.abs(q.x - x) < 4); return q && { x: q.x, y: q.y, w: q.width, h: q.height }; }, r.x0 + e * r.pps);
    if (!c) { console.log('REFUSE: no script clip starts at', e); return; }
    await p.mouse.move(c.x + 30, c.y + c.h / 2); await wait(500);
    // grabbed low on its left side, because the fade dot (TimelineFader__FadeHandle) sits over the handle's middle and a
    // grab there drags the fade instead (IMG_6078)
    const h = await p.evaluate(([left, top]) => { const e = [...document.querySelectorAll('.TimelineTau__HandleLeft')].find(e => { const q = e.getBoundingClientRect(); return Math.abs(q.x - left) < 4 && Math.abs(q.y - top) < 6; }); if (!e) return null; const q = e.getBoundingClientRect(); return { x: q.x + 2, y: q.y + q.height - 3 }; }, [c.x, c.y]);
    if (!h) { console.log('REFUSE: the clip shows no HandleLeft; check the selector'); return; }
    const x2 = h.x - add * r.pps;
    try {
      await p.mouse.move(h.x, h.y); await wait(200); await p.mouse.down(); await wait(300);
      for (let i = 1; i <= 30; i++) { await p.mouse.move(h.x + (x2 - h.x) * i / 30, h.y); await wait(20); }
      await wait(500);
    } finally { await p.mouse.up(); }
    await wait(1500);
    console.log('lead', e, (add > 0 ? '+' : '') + add, 'total', before, '->', (await timecode()).total);
  },
  // trim a clip's end to <sec>, the cover image's 5.0s: coarse with the whole reel on screen, then fine zoomed in, the
  // same two passes the text cover uses. An image dropped from Overlays comes in as long as the whole reel (257)
  async trim(id, sec) {
    const end = +sec;
    const box = async () => (await clips()).find(c => c.id === id);
    let r = await fit(); let c = await box();
    if (!c) { console.log('no clip', id, 'on screen'); return; }
    await p.mouse.click(c.x + 15, c.y + 10); await wait(500);
    if (c.x + c.w - (r.x0 + end * r.pps) > 3) { await drag(c.x + c.w - 2, c.y + 10, r.x0 + end * r.pps, c.y + 10); }
    r = await focus(end); c = await box();
    if (c && Math.abs(c.x + c.w - (r.x0 + end * r.pps)) > 1) { await p.mouse.click(Math.max(c.x, 20) + 15, c.y + 10); await wait(500); c = await box(); await drag(c.x + c.w - 2, c.y + 10, r.x0 + end * r.pps, c.y + 10); }
    c = await box(); r = await ruler();
    console.log('clip ends at', c ? ((c.x + c.w - r.x0) / r.pps).toFixed(2) : '?', 's');
  },
  // the short pauses inside lines ("British English or ... are there"): zoomed out to fit, Descript draws no chip for a
  // gap under about a second, so `gaps` never sees them. This zooms in until they render, walks the timeline a screen at
  // a time and lists (or with --delete removes) every gap of at least <min> seconds and under 3, skipping the wide
  // placeholder rows Descript lays over parts of the word bar it has not drawn, which carry long times and are not gaps.
  // --skip 2.86 keeps the gaps of the lengths listed, as `gaps` does, for a kept tail under 3s (266, 20 Oct 2026)
  async shortgaps(min = '0.2', ...rest) {
    const del = rest.includes('--delete') ? '--delete' : undefined;
    const ki = rest.indexOf('--skip'); const keepLens = ki >= 0 ? String(rest[ki + 1]).split(',').map(Number) : [];
    const kept = (g) => keepLens.some(k => Math.abs(k - g.s) < 0.005);
    const total = () => timecode().then(t => t.total.split(':').reduce((a, x) => a * 60 + +x, 0));
    // in until a short gap draws as its own chip, about 150 pixels a second, but no further than the ruler can be read
    // (past that its labels go to 0:02.25 and the seconds-to-pixels reading is lost)
    await fit();
    for (let i = 0; i < 12; i++) { const r = await ruler(); if (r && r.pps >= 150) break; await zoom('in', 1); if (!(await ruler())) { await zoom('out', 1); break; } }
    await toStart();
    const onScreen = () => p.evaluate(() => [...document.querySelectorAll('.Wordbar__FullGap')].map(e => { const r = e.getBoundingClientRect(); return { s: parseFloat(e.querySelector('.Wordbar__FullGap__TimeIndicator')?.textContent), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, l: r.x }; }));
    const found = []; const skip = []; let removed = 0;
    // the walk ends at the end of the video; the cap only guards a ruler that never reads the end (a 40 minute talk is
    // about 370 screens at this zoom, so the old 80 stopped eight minutes in)
    for (let step = 0; step < 1000; step++) {
      for (let i = 0; i < 40; i++) {
        const r0 = await ruler(); const g = (await onScreen()).find(g => g.s >= +min && g.s < 3 && !kept(g) && g.w < 600 && g.l > 15 && g.l + g.w < 1215 && !(r0 && skip.some(t => Math.abs(t - (g.x - r0.x0) / r0.pps) < 0.1)));
        if (!g) break;
        const r = await ruler(); const at = r ? +((g.x - r.x0) / r.pps).toFixed(1) : null;
        // a chip can also hold speech while the words stay in the transcript: Descript squeezed "So if you haven't used
        // plan mode before, give it a try" into 1.2s either side of a 1.05s "pause" that was the rest of the line, and the
        // delete clipped the line (277, 16 Oct 2026). So the words in the 1.5s either side are read for pace, and a chip
        // beside words running faster than anyone speaks (7.5 a second over four or more) is left alone
        const pace = r && await p.evaluate(({ l, z, pps }) => {
          const ws = [...document.querySelectorAll('.Wordbar__Word')].map(e => { const b = e.getBoundingClientRect(); return { a: b.x, z: b.x + b.width, n: (e.innerText || '').trim().split(/\s+/).filter(Boolean).length }; }).filter(w => w.n);
          const side = (sel, span) => { const n = sel.reduce((s, w) => s + w.n, 0); return n >= 4 && span > 0 ? n / (span / pps) : 0; };
          const pre = ws.filter(w => w.z <= l + 2 && w.z >= l - 1.5 * pps), post = ws.filter(w => w.a >= z - 2 && w.a <= z + 1.5 * pps);
          return Math.max(side(pre, l - Math.min(...pre.map(w => w.a))), side(post, Math.max(...post.map(w => w.z)) - z));
        }, { l: g.l, z: g.l + g.w, pps: r.pps });
        if (pace > 7.5) {
          if (!skip.includes(at)) console.log('NOT a pause, the words beside it run at', pace.toFixed(1), 'a second, so it holds speech; left', g.s, 'at', at);
          skip.push(at); continue;
        }
        if (del !== '--delete') { if (!found.some(f => Math.abs(f[0] - at) < 0.05)) found.push([at, g.s]); break; }
        // a chip can stand for a word Descript has lost the timing of (a corrected word, 257: "claude.md" went as a
        // 0.73s gap), so the words are read before and after, and a deletion that took any is undone and skipped
        const words = async () => (await blocks()).map(b => b[1]).join(' ').replace(/\s+/g, ' ').trim();
        const before = await words();
        await p.mouse.click(g.x, g.y); await wait(400); await p.keyboard.press('Backspace'); await wait(1000);
        if ((await words()) !== before) {
          await p.evaluate(() => document.activeElement?.blur()); await p.locator('button[aria-label^="Undo"]').first().click(); await wait(2200);
          console.log('NOT a pause, it held words; undone', g.s, 'at', at, (await words()) === before ? 'restored' : 'CHECK THE TRANSCRIPT');
          skip.push(at); continue;
        }
        removed++; console.log('deleted', g.s, 'at', at, '->', (await timecode()).total);
      }
      if (del !== '--delete') { for (const g of await onScreen()) if (g.s >= +min && g.s < 3 && !kept(g) && g.w < 600 && g.l > 15 && g.l + g.w < 1215) { const r = await ruler(); const at = +((g.x - r.x0) / r.pps).toFixed(1); if (!skip.some(t => Math.abs(t - at) < 0.1) && !found.some(f => Math.abs(f[0] - at) < 0.05)) found.push([at, g.s]); } }
      const r = await ruler(); if (!r || (1215 - r.x0) / r.pps >= await total()) break;
      await unscrollPage(); await p.mouse.move(600, r.y + 60); await p.mouse.wheel(900, 0); await wait(500);
    }
    if (del === '--delete') console.log('removed', removed, 'total', (await timecode()).total);
    else console.log('short gaps', JSON.stringify(found));
  },
  // the pauses in a video past about ten minutes, where the fitted word bar draws a few chips and placeholders for the rest,
  // so `gaps` misses most of them (part 8, 9 Nov 2026, 5 of about 25). Walks the timeline zoomed in and reads the waveform
  // under each chip, so a chip with speech under it, a take Descript never transcribed, is listed and left.
  // node descript.mjs longgaps [min seconds, 1 by default] [--delete], which undoes any delete that took words
  async longgaps(min = '1', del) {
    const words = async () => (await blocks()).map(b => b[1]).join(' ').replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
    const total = () => timecode().then(t => t.total.split(':').reduce((a, x) => a * 60 + +x, 0));
    const chips = () => p.evaluate(() => [...document.querySelectorAll('.Wordbar__FullGap')].filter(e => !/m/.test(e.querySelector('.Wordbar__FullGap__TimeIndicator')?.textContent || '')).map(e => { const r = e.getBoundingClientRect(); return { s: parseFloat(e.querySelector('.Wordbar__FullGap__TimeIndicator')?.textContent), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, l: r.x }; }));
    // the longest run of columns where the waveform is drawn taller than the flat line of a silence
    const LOUDEST = `import sys,io
from PIL import Image
im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('L');w,h=im.size;px=im.load();best=run=0
for x in range(w):
  bg=max(px[x,y] for y in range(h));n=sum(1 for y in range(h) if bg-px[x,y]>50)
  run=run+1 if n>=5 else 0;best=max(best,run)
print(best)`;
    const speech = async (g, pps) => {
      const box = await p.evaluate(() => { const r = document.querySelector('svg[class*="Waveform-module"]')?.getBoundingClientRect(); return r && { y: r.y, h: r.height }; });
      const png = await p.screenshot({ clip: { x: g.l, y: box.y, width: g.w, height: box.h } });
      return +execFileSync('python3', ['-c', LOUDEST], { input: png }).toString() / pps;
    };
    await fit(); await zoom('in', 2); await toStart();
    const seen = []; let removed = 0;
    for (let step = 0; step < 1000; step++) {
      for (let i = 0; i < 40; i++) {
        const r = await ruler(); if (!r) break;
        const g = (await chips()).find(g => g.s >= +min && g.l > 15 && g.l + g.w < 1215 && !seen.some(t => Math.abs(t - (g.x - r.x0) / r.pps) < 0.1));
        if (!g) break;
        const at = +((g.l - r.x0) / r.pps).toFixed(1), run = await speech(g, r.pps);
        seen.push((g.x - r.x0) / r.pps);
        if (run >= 0.3) { console.log('KEPT, speech under it', g.s, 'at', at, 'longest run', run.toFixed(2)); continue; }
        if (del !== '--delete') { console.log('silent', g.s, 'at', at, 'longest run', run.toFixed(2)); continue; }
        const before = await words();
        await p.mouse.click(g.x, g.y); await wait(400); await p.keyboard.press('Backspace'); await wait(1200);
        if ((await words()) !== before) {
          await p.evaluate(() => document.activeElement?.blur()); await p.locator('button[aria-label^="Undo"]').first().click(); await wait(2200);
          console.log('NOT a pause, it held words; undone', g.s, 'at', at, (await words()) === before ? 'restored' : 'CHECK THE TRANSCRIPT');
          continue;
        }
        removed++; seen.pop(); console.log('deleted', g.s, 'at', at, '->', (await timecode()).total);
      }
      const r = await ruler(); if (!r || (1215 - r.x0) / r.pps >= await total()) break;
      await unscrollPage(); await p.mouse.move(600, r.y + 60); await p.mouse.wheel(400, 0); await wait(700);
    }
    if (del === '--delete') console.log('removed', removed, 'total', (await timecode()).total);
  },
  // the waveform around every script clip edge, zoomed in, saved as edge-<sec>.png with the edge drawn in red, plus the
  // drawn height just either side (read only). A cut that bit into a word shows speech running hard up to the line on
  // one side, where a clean cut sits in a dip on both (IMG_6078, 15 Nov 2026, Oli: "you've massively over cropped it").
  // node descript.mjs edges [seconds either side, 0.4 by default]
  async edges(span = '0.4') {
    const w = +span;
    await fit();
    const d = await p.evaluate(() => [...document.querySelectorAll('.TimelineTau[data-duration]')].map(e => parseFloat(e.getAttribute('data-duration'))));
    const cuts = []; let acc = 0; for (const s of d.slice(0, -1)) { acc += s; cuts.push(+acc.toFixed(2)); }
    const HEIGHT = `import sys,io,json
from PIL import Image, ImageDraw
im=Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('RGB');g=im.convert('L');W,H=g.size;px=g.load()
col=[]
for x in range(W):
  bg=max(px[x,y] for y in range(H));col.append(sum(1 for y in range(H) if bg-px[x,y]>50))
m=W//2;k=max(2,int(W*float(sys.argv[2])/(2*float(sys.argv[1]))))
L=sum(col[m-k:m])/k;R=sum(col[m+1:m+1+k])/k
ImageDraw.Draw(im).line([(m,0),(m,H)],fill=(255,0,0),width=2);im.save(sys.argv[3])
print(json.dumps([round(L,1),round(R,1),max(col)]))`;
    for (const e of cuts) {
      const r = await focus(e);
      const x = r ? r.x0 + e * r.pps : 0, half = r ? w * r.pps : 0;
      // the script's own waveform, inside its paragraph clips; the first Waveform on the page is an overlay's click track
      // whenever an overlay sits above the script
      const box = r && await p.evaluate(x => { const s = [...document.querySelectorAll('[data-testid="timeline-tau"] svg[class*="Waveform-module"]')].map(e => e.getBoundingClientRect()).find(q => q.x - 2 <= x && q.x + q.width + 2 >= x); return s && { y: s.y, h: s.height }; }, x);
      if (!r || !box) { console.log(e, 'no ruler or script waveform'); continue; }
      const png = await p.screenshot({ clip: { x: Math.max(0, x - half), y: box.y, width: 2 * half, height: box.h } });
      const [L, R, top] = JSON.parse(execFileSync('python3', ['-c', HEIGHT, String(w), '0.06', `edge-${e}.png`], { input: png }).toString());
      console.log(e, 'height in the 0.06s before', L, 'after', R, 'loudest', top, `edge-${e}.png`);
    }
  },
  // start and length of each script segment (one per transcript block), for the card and click times
  async segments() {
    await fit();
    const d = await p.evaluate(() => [...document.querySelectorAll('.TimelineTau[data-duration]')].map(e => parseFloat(e.getAttribute('data-duration'))));
    const bl = await blocks(); let acc = 0;
    d.forEach((s, i) => { console.log(acc.toFixed(2), `+${s}`, (bl[i]?.[1] || '').replace(/\s*\u{1F4CD}\s*/gu, ' ').trim().slice(0, 60)); acc += s; });
    console.log('total', acc.toFixed(2));
  },
  // where a clip starts, measured zoomed in (read only): node descript.mjs measure <clipId> [roughly where, in seconds]
  // a short clip (a click) does not render zoomed out, so give it the rough time
  async measure(id, near) { console.log(id, 'starts at', (await measure(id, near)).toFixed(3), 's'); },
  // every word's start in the cut, read from the timeline's word bar zoomed in, where each word is drawn at its own
  // place (read only): node descript.mjs words [zoom steps, 3 by default, where a pixel is about 10ms; at 5 the ruler shows too few labels to read]. The SRT only gives a caption's start, and a card that should
  // come in on its words came in early on 289 (Oli, 22 Oct 2026), so a card's start is taken from here
  async words(steps = '3') {
    const total = (await timecode()).total.split(':').reduce((a, x) => a * 60 + +x, 0);
    await fit(); await zoom('in', +steps); await toStart();
    const seen = new Map();
    for (let i = 0; i < 400; i++) {
      let r = await ruler();
      // a scroll can leave the page itself scrolled, which hides the ruler's labels for a moment
      for (let k = 0; !r && k < 4; k++) { await unscrollPage(); await wait(600); r = await ruler(); }
      if (!r) { console.log('lost the ruler near', [...seen.keys()].pop(), 's; run again'); break; }
      // under load the timeline is still scrolling half a second after the wheel, and words read against a ruler taken a
      // moment earlier came out up to 0.45s early on two passes of the same cut (326, 13 Nov 2026), so the ruler is read
      // until two readings agree, and again after the words, and a pass where it moved is read again
      const readWords = () => p.evaluate(() => [...document.querySelectorAll('.Wordbar__Word')].map(e => [e.textContent.trim(), e.getBoundingClientRect().x]).filter(([t, x]) => t && x > 0 && x < 1230));
      let ws = null;
      for (let k = 0; k < 12; k++) {
        await wait(300); const n = await ruler(); if (!n) continue;
        if (Math.abs(n.x0 - r.x0) > 0.5) { r = n; continue; }
        const got = await readWords(); const after = await ruler();
        if (after && Math.abs(after.x0 - n.x0) <= 0.5) { r = n; ws = got; break; }
        r = after || n;
      }
      if (!ws) { console.log('the timeline would not settle near', [...seen.keys()].pop(), 's; run again'); break; }
      for (const [t, x] of ws) { const s = (x - r.x0) / r.pps; if (s >= 0) seen.set(s.toFixed(2), t); }
      if (r.x0 + total * r.pps < 1230) break;
      await p.mouse.move(600, r.y + 60); await p.mouse.wheel(900, 0); await wait(500);
    }
    const rows = [...seen].sort((a, c) => +a[0] - +c[0]);
    for (const [s, t] of rows) console.log(`${s}\t${t}`);
    // a pause can hide inside a group's last word, Descript stretching it over a look at the notes (312's "usage.", 334's
    // "and he calls it the canary" at 3.7 seconds for six words, which Oli found after the finish, 20 Nov 2026), so every
    // group running slower than 0.6 seconds a word is listed, to be read on `edges` and taken in with `trimend`
    const groups = rows.filter(([s, t], i) => !(i + 1 < rows.length && rows[i + 1][1] === t && +rows[i + 1][0] - +s < 0.05));
    const slow = [];
    groups.forEach(([s, t], i) => {
      const end = i + 1 < groups.length ? +groups[i + 1][0] : total;
      const n = t.split(/\s+/).filter(Boolean).length, per = (end - +s) / n;
      if (per > 0.6 && end - +s > 0.9) slow.push(`${s} to ${end.toFixed(2)}, ${(end - +s).toFixed(2)}s for ${n} word${n > 1 ? 's' : ''}: ${t}`);
    });
    console.log(slow.length ? `SLOW, a pause may hide in the last word, read each on edges:\n${slow.join('\n')}` : 'SLOW none');
  },
  // every silence in the cut, read off the script's own waveform rather than Descript's word timings, which stretch a line's
  // last word over the pause after it so no gap chip shows (336, 23 Nov 2026, "which is great" ran on 1.2 seconds of
  // silence that `shortgaps` never saw and the SLOW list passed once a guessed trim brought it under 0.6 seconds a word).
  // Each clip's waveform is an SVG path of amplitude points in the page, so the timeline is walked zoomed in, every point
  // placed on the ruler, and each run quieter than the floor for <min> seconds or more is listed with the clip edge it
  // touches: a tail (silence before a clip's end), a lead (after a clip's start) or inside a line. Read only.
  // node descript.mjs silences [min seconds, 0.25] [floor, 1.5 of the waveform's 50]
  async silences(min = '0.25', floor = '1.5') {
    const MIN = +min, TH = +floor;
    const total = (await timecode()).total.split(':').reduce((a, x) => a * 60 + +x, 0);
    await fit();
    const d = await p.evaluate(() => [...document.querySelectorAll('.TimelineTau[data-duration]')].map(e => parseFloat(e.getAttribute('data-duration'))));
    const edges = []; let acc = 0; for (const x of d) { acc += x; edges.push(+acc.toFixed(2)); }
    await zoom('in', 3); await toStart();
    const amp = new Map();
    for (let i = 0; i < 400; i++) {
      let r = await ruler();
      for (let k = 0; !r && k < 4; k++) { await unscrollPage(); await wait(600); r = await ruler(); }
      if (!r) { console.log('lost the ruler; run again'); break; }
      let pts = null;
      for (let k = 0; k < 12; k++) {
        await wait(300); const n = await ruler(); if (!n) continue;
        if (Math.abs(n.x0 - r.x0) > 0.5) { r = n; continue; }
        // Descript draws each clip's fine waveform in pieces as it loads, so a clip whose path stops short of its own width
        // on screen is waited on, the timeline nudged to redraw it, for up to about fifteen seconds (336, 23 Nov 2026)
        const readAll = () => p.evaluate(() => { let short = 0; const pts = [...document.querySelectorAll('[data-testid="timeline-tau"] svg[class*="Waveform-module"]')].flatMap(sv => {
          const b = sv.getBoundingClientRect(), vbw = +(sv.getAttribute('viewBox') || '0 0 1 1').split(' ')[2] || 1;
          // a clip holding an earlier cut draws one path per piece of the source, so every path is read, not the first
          const dd = [...sv.querySelectorAll('path')].map(q => q.getAttribute('d') || '').join(' ');
          const ps = [...dd.matchAll(/[ML]([0-9.]+),([0-9.]+)/g)].map(m => [b.x + (+m[1]) * b.width / vbw, Math.abs(+m[2] - 50)]);
          const lo = Math.max(b.x, 0), hi = Math.min(b.x + b.width, 1230), mx = Math.max(-1e9, ...ps.map(q => q[0]));
          if (hi - lo > 8 && mx < hi - 6) short = Math.max(short, hi - Math.max(mx, lo));
          return ps; }); return { pts, short }; });
        let got = await readAll();
        for (let w = 0; w < 10 && got.short > 0; w++) { await p.mouse.move(600, n.y + 60); await p.mouse.wheel(w % 2 ? 1 : -1, 0); await wait(1500); got = await readAll(); }
        if (got.short > 0) console.log('PARTIAL: a clip near', ((600 - n.x0) / n.pps).toFixed(1), 's is still drawn', got.short.toFixed(0), 'pixels short');
        got = got.pts;
        const after = await ruler();
        if (after && Math.abs(after.x0 - n.x0) <= 0.5) { r = n; pts = got; break; }
        r = after || n;
      }
      if (!pts) { console.log('the timeline would not settle; run again'); break; }
      // Descript first draws a coarse waveform, about 12 points a second, and fills in the fine one, about 80, a moment later;
      // the coarse one averages quiet speech into silence (336's "for yourself." read as a second of silence and a snip placed
      // on it took "so"), so a screen is read again until it is fine, and the run stops rather than report off a coarse one
      const onScreen = pts.filter(([x]) => x >= 0 && x <= 1230), span = 1230 / r.pps;
      if (onScreen.length / span < 40) {
        let ok = false;
        for (let k = 0; k < 8 && !ok; k++) { await wait(1500); const again = await p.evaluate(() => [...document.querySelectorAll('[data-testid="timeline-tau"] svg[class*="Waveform-module"]')].flatMap(sv => { const b = sv.getBoundingClientRect(), vbw = +(sv.getAttribute('viewBox') || '0 0 1 1').split(' ')[2] || 1; const dd = [...sv.querySelectorAll('path')].map(q => q.getAttribute('d') || '').join(' '); return [...dd.matchAll(/[ML]([0-9.]+),([0-9.]+)/g)].map(m => [b.x + (+m[1]) * b.width / vbw, Math.abs(+m[2] - 50)]); }));
          const n = again.filter(([x]) => x >= 0 && x <= 1230).length; if (n / span >= 40) { pts = again; ok = true; } }
        const blank = (await ruler()) && onScreen.length === 0;
        if (!ok && !blank) { console.log('COARSE: the waveform near', ((600 - r.x0) / r.pps).toFixed(1), 's stayed at', (onScreen.length / span).toFixed(0), 'points a second; run again, nothing reported'); return; }
      }
      if (process.env.DBG) { const xs = pts.filter(([x]) => x >= 0 && x <= 1230).map(([x]) => (x - r.x0) / r.pps); console.log('page x0', r.x0.toFixed(0), 'pps', r.pps.toFixed(1), 'view', (-r.x0 / r.pps).toFixed(2), 'to', ((1230 - r.x0) / r.pps).toFixed(2), 'points', xs.length, 'from', Math.min(...xs).toFixed(2), 'to', Math.max(...xs).toFixed(2)); }
      for (const [x, a] of pts) { if (x < 0 || x > 1230) continue; const t = +((x - r.x0) / r.pps).toFixed(2); if (t < 0 || t > total) continue; amp.set(t, Math.max(amp.get(t) ?? 0, a)); }
      if (r.x0 + total * r.pps < 1230) break;
      // a step of 600 pixels overlaps the last screen, since a 900 pixel step left stretches unread (336's 5.25 to 6.28)
      await p.mouse.move(600, r.y + 60); await p.mouse.wheel(600, 0); await wait(500);
    }
    const ts = [...amp.keys()].sort((a, b) => a - b);
    if (process.env.DUMP) { const [lo, hi] = process.env.DUMP.split('-').map(Number); console.log(ts.filter(t => t >= lo && t <= hi).map(t => `${t.toFixed(2)}:${amp.get(t).toFixed(1)}`).join(' ')); }
    // a hole in the points is unread, never silence, so it ends a run and is reported on its own
    const runs = [], holes = []; let run = null, prev = null;
    for (const t of ts) {
      if (prev !== null && t - prev > 0.06) { if (run) { runs.push(run); run = null; } holes.push([prev, t]); }
      const q = amp.get(t) < TH; if (q && !run) run = [t, t]; else if (q) run[1] = t; else if (run) { runs.push(run); run = null; }
      prev = t;
    }
    if (run) runs.push(run);
    if (ts.length && ts[0] > 0.06) holes.unshift([0, ts[0]]);
    if (ts.length && total - ts[ts.length - 1] > 0.06) holes.push([ts[ts.length - 1], total]);
    const out = runs.filter(([a, z]) => z - a >= MIN).map(([a, z]) => {
      const inside = edges.find(e => e > a + 0.05 && e < z - 0.05 && e < total - 0.05);
      if (inside !== undefined) return `${a.toFixed(2)} to ${z.toFixed(2)}  ${(z - a).toFixed(2)}s  join at ${inside}, tail ${(inside - a).toFixed(2)} and lead ${(z - inside).toFixed(2)}`;
      const tail = edges.find(e => Math.abs(e - z) < 0.12), lead = [0, ...edges].find(e => Math.abs(e - a) < 0.12);
      const where = tail !== undefined && tail < total - 0.05 ? `tail, clip ends ${tail}` : lead !== undefined && lead > 0 ? `lead, clip starts ${lead}` : a < 0.12 ? 'before the first word' : tail !== undefined ? 'after the last word' : 'inside a line';
      return `${a.toFixed(2)} to ${z.toFixed(2)}  ${(z - a).toFixed(2)}s  ${where}`;
    });
    console.log(`read ${ts.length} points over ${total.toFixed(2)}s, edges ${edges.slice(0, -1).join(' ')}`);
    console.log(out.length ? out.join('\n') : `no silence of ${MIN}s or more`);
    if (holes.length) console.log(`UNREAD, run again before trusting the list: ${holes.map(([a, z]) => `${a.toFixed(2)} to ${z.toFixed(2)}`).join(', ')}`);
  },
  async fit() { console.log(await fit()); },
  // reload the editor, for a stale page: a frozen seek after drop or place (255), or a connector upload that stays greyed in
  // Files and will not drop until the page fetches it again (273's 690MB overlay, 22 Oct 2026). Descript has saved by then
  async reload() { await p.reload({ waitUntil: 'domcontentloaded' }); await p.waitForSelector('[aria-label="Project Transcript"]', { timeout: 60000 }); await wait(5000); console.log(await timecode()); },
  async zoom(dir, n = '1') { await zoom(dir, +n); console.log(await ruler()); },
  async seek(sec) { await fit(); console.log(await seek(+sec)); },
  async clips() { for (const c of await clips()) console.log(JSON.stringify(c)); },
  // drag a file or stock item (by its visible name in the open side panel) onto the canvas or the timeline.
  // Overlays dropped on the canvas land at 0 whatever the playhead; move them with `move` afterwards.
  async drop(name, x = '968', y = '330') {
    // the cards sit in the project's Overlays folder; placing a card leaves the Properties panel open
    await panel('Project');
    // a folder opens from the arrow left of its name, not the name; after a connector upload it shows collapsed
    // a collapsed folder keeps its files in the page, hidden, so the test is visibility, not presence (253, 7 Oct 2026)
    if (!(await p.getByText(name, { exact: true }).first().isVisible().catch(() => false))) {
      const f = await p.getByText('Overlays', { exact: true }).first().boundingBox();
      if (f) { await p.mouse.click(f.x - 18, f.y + f.height / 2); await wait(1200); }
    }
    if (!(await p.getByText(name, { exact: true }).count())) { console.log('not in the Overlays folder:', name); return; }
    const r = await p.getByText(name, { exact: true }).first().boundingBox();
    // only clips drawn on screen are in the page, so both lists are taken with the whole timeline fitted;
    // zoomed in, a card scrolled out of view reads as new and the next move takes the wrong one (249, 5 Oct 2026)
    await fit(); const before = new Set((await clips()).map(c => c.id));
    // from 5 Nov 2026 a drag of the file onto the canvas adds nothing, so the file's own right-click "Add as new layer"
    // puts it on at the playhead; the drag stays as the fallback
    await p.mouse.click(r.x + r.width / 2, r.y + r.height / 2, { button: 'right' }); await wait(800);
    const add = p.getByRole('menuitem', { name: 'Add as new layer' });
    if (await add.count()) await add.click(); else { await p.keyboard.press('Escape'); await drag(r.x + r.width / 2, r.y + r.height / 2, +x, +y); }
    await wait(6000);
    await fit(); const added = (await clips()).filter(c => !before.has(c.id));
    if (added.length !== 1) console.log('WARNING: expected one new clip, found', added.length);
    console.log('added', JSON.stringify(added));
  },
  // move a clip so it starts at <seconds>, measured against the ruler; refuses a clip hidden under the script track
  async move(id, sec) {
    // coarse move zoomed out, when the clip is long enough to render there (cards are; clicks are not)
    await fit();
    let r = await ruler();
    if (await findClip(id)) {
      const c = await safeBox(id); r = await ruler();
      await drag(c.x + Math.min(20, c.width / 2), c.y + 12, c.x + Math.min(20, c.width / 2) + (r.x0 + +sec * r.pps + 2 - c.x), c.y + 12);
    }
    // fine move zoomed in, with the target in the middle of the screen
    await zoom('in', 4); await toStart();
    r = await ruler();
    await p.mouse.move(600, r.y + 60); await p.mouse.wheel(r.x0 + +sec * r.pps - 600, 0); await wait(500);
    let c = await safeBox(id); r = await ruler();
    const t2 = r.x0 + +sec * r.pps + 2;
    if (Math.abs(c.x - t2) > 0.5) await drag(c.x + Math.min(20, c.width / 2), c.y + 12, c.x + Math.min(20, c.width / 2) + (t2 - c.x), c.y + 12);
    c = await safeBox(id); r = await ruler(); console.log('starts at', ((c.x - 2 - r.x0) / r.pps).toFixed(3), 's', (await timecode()).total);
  },
  // line clip A's start up with clip B's (a click with its card): node descript.mjs align <clickId> <cardId>
  async align(a, bId) {
    const sec = await measure(bId); console.log('card starts at', sec.toFixed(3));
    await commands.move(a, sec.toFixed(3));
  },
  // size and place the selected layer: node descript.mjs place <clipId> 1400 1080 3020  (W, centre X, centre Y)
  // move the captions up or down without reapplying the preset
  async capy(y) {
    // picked from the Layers list, never the track: with the caption track below the timeline's fold the click took
    // the Script and moved the whole video down (287, 21 Oct 2026)
    await selectLayer('Bold: Two words'); await field('Y', s(+y));
    console.log('captions', JSON.stringify({ W: await readField('W'), H: await readField('H'), X: await readField('X'), Y: await readField('Y') }));
  },
  // move a layer picked by its name in the Layers list: node descript.mjs layery Script 1920
  async layery(name, y) {
    if (name === 'Script') await selectScript(); else await selectLayer(name);
    await field('Y', s(+y)); console.log(await selectedTitle(), 'Y', await readField('Y'));
  },
  async place(id, w, x, y) {
    const c = await safeBox(id); await p.mouse.click(c.x + c.width / 2, c.y + 12); await wait(600);
    await panel('Properties');
    console.log('layer', await selectedTitle());
    await field('W', s(+w)); await field('X', s(+x)); await field('Y', s(+y));
    await p.screenshot({ path: 'place.png', clip: { x: 1230, y: 50, width: 370, height: 600 } }); console.log('place.png');
  },
  // set a clip's volume and read it back: node descript.mjs vol <clipId> 50
  async vol(id, pct) {
    const c = await safeBox(id); await p.mouse.click(c.x + c.width / 2, c.y + 12); await wait(600);
    await panel('Properties');
    const pos = await p.evaluate(() => { for (const e of document.querySelectorAll('div,span')) { if (e.children.length === 0 && e.textContent.trim() === 'Audio') { const r = e.getBoundingClientRect(); if (r.x > 1235) return [r.x + 30, r.y + 40]; } } });
    await p.mouse.dblclick(pos[0], pos[1]); await p.keyboard.press('Meta+a'); await p.keyboard.type(pct); await p.keyboard.press('Enter'); await wait(700);
    const v = await p.evaluate(() => [...document.querySelectorAll('input')].filter(i => i.getBoundingClientRect().x > 1235).map(i => i.value));
    console.log(await selectedTitle(), 'inputs', v.join('|'));
  },
  async panel(name) { await panel(name); console.log('open', name); },

  // remove a layer this skill added and is replacing: a clip by id (give a rough time for a click) or a text layer by its label
  async remove(what, near) {
    let x, y;
    if (/^[0-9a-f]{8}-/.test(what)) { if (near !== undefined) await focus(+near); else await fit(); const c = await safeBox(what); x = c.x + Math.min(10, c.width / 2); y = c.y + 12; }
    // a layer by its name is right-clicked on its row in the Layers list, which carries Delete for every kind of layer; the
    // timeline's own right-click at a name's track opened the scene menu, which has none, on 273's image cover (23 Oct 2026)
    else {
      await fit();
      const r = await p.evaluate(n => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim() === n && e.getBoundingClientRect().x > 1235); if (!e) return null; e.scrollIntoView({ block: 'center' }); for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el) el.scrollTop = 0; const q = e.getBoundingClientRect(); return { x: q.x + q.width / 2, y: q.y + q.height / 2 }; }, what);
      if (r) { x = r.x; y = r.y; }
      else { const t = await textTrack(what); if (!t) { console.log('no layer', what); return; } x = t.x + 10; y = t.y + t.h / 2; }
    }
    await p.mouse.click(x, y, { button: 'right' }); await wait(800);
    await p.getByRole('menuitem', { name: 'Delete' }).first().click(); await wait(1000);
    console.log('removed', what, (await timecode()).total);
  },
  // remove every Zoom and pan on the Script layer (to redo the hook zoom)
  async unzoom() {
    await selectScript();
    // enough passes for a reel's every zoom: with the hook, three punches and a push there are nine, and a cap of six left
    // two behind on 302, after which the next addZoom opened a leftover's settings instead of its own (2 Nov 2026)
    for (let i = 0; i < 30; i++) {
      const h = await heading('Animation');
      const rows = await p.evaluate(y => [...document.querySelectorAll('div,span')].filter(e => e.children.length === 0 && e.textContent.trim() === 'Zoom and pan' && e.getBoundingClientRect().y > y && e.getBoundingClientRect().x > 1235).map(e => e.getBoundingClientRect().y), h.y);
      if (!rows.length) break;
      await p.getByRole('button', { name: 'Remove animation' }).first().click(); await wait(900);
    }
    const h = await heading('Animation');
    const left = await p.evaluate(y => [...document.querySelectorAll('div,span')].filter(e => e.children.length === 0 && e.textContent.trim() === 'Zoom and pan' && e.getBoundingClientRect().y > y && e.getBoundingClientRect().x > 1235).length, h.y);
    console.log('zooms left', left);
  },
  // read-only health check before touching a project: timecode, ruler, transcript, controls
  async selftest() {
    const tc = await timecode(); const total = tc.total.split(':').reduce((a, x) => a * 60 + +x, 0);
    const r = await fit(); const bl = await blocks();
    const btns = await p.evaluate(() => ['Zoom In', 'Zoom Out'].map(n => !!document.querySelector(`[aria-label="${n}"]`)));
    const rail = await p.evaluate(() => ['Project', 'Properties', 'Elements', 'Captions', 'Media'].map(n => [...document.querySelectorAll('div,button')].some(e => e.textContent.trim() === n && e.getBoundingClientRect().x > 1515)));
    const ok = total > 0 && r && r.pps > 0 && bl.length > 0 && btns.every(Boolean) && rail.every(Boolean);
    console.log(ok ? 'OK' : 'FAIL', JSON.stringify({ total, pps: r && +r.pps.toFixed(2), blocks: bl.length, zoomButtons: btns, rail }));
    // the Script fills the frame before any zoom goes on, so its width is the project's; a phone set to 1080p makes a 1080
    // by 1920 project, and every position here assumes 2160 unless DESCRIPT_FRAME_W says otherwise (IMG_6048, 13 Nov 2026)
    await selectScript(); await panel('Properties'); await wait(500);
    const sw = +(await readField('W'));
    console.log(sw === FW ? `frame ${sw} wide` : `WARNING the Script is ${sw} wide; if no zoom is on yet, run every command with DESCRIPT_FRAME_W=${sw} in front`);
  },
  // compare the transcript with the script's rows and propose the cuts that leave only the last full take of each row.
  // node descript.mjs plan <script.md> "<heading text>" [--apply]
  async plan(file, head, apply) {
    const rows = scriptRows(file, head).map(tok);
    const bl = await fullTranscript();
    const T = []; bl.forEach(([k, t]) => tok(t).forEach(x => T.push({ ...x, k })));
    // a row matches where its first words start and the words that follow share most of the row (script rows are close to, not exactly, what was said)
    const { cuts, log } = planCuts(rows, T); log.forEach(l => console.log(l)); if (cuts === null) return;
    if (!cuts.length) { console.log('no cuts: the transcript is the script'); return; }
    // a long cut prints its start and its end, and every cut the words kept after it, so where each one stops can be read before --apply
    cuts.forEach(([a, z], i) => {
      const said = T.slice(a, z).map(x => x.w).join(' ');
      const keeps = T.slice(z, z + 6).map(x => x.w).join(' ');
      console.log(`cut ${i + 1}: "${said.length > 230 ? said.slice(0, 140) + ' [...] ' + said.slice(-80) : said}" | keeps from "${keeps}"`);
    });
    if (apply !== '--apply') { console.log('dry run; add --apply to make these cuts'); return; }
    for (const [a, z] of cuts.reverse()) {
      const A = T[a], Z = T[z];
      const kB = Z ? Z.k : bl[bl.length - 1][0], oB = Z ? Z.s : bl[bl.length - 1][1].length;
      await cutAt(A.k, A.s, kB, oB);
      console.log('cut ->', (await timecode()).total);
    }
  },
  // apply "Bold: Two words" and size it to one row: W 600, H 130, centre 1080, 2480, just under the chin (Oli, 6 Oct 2026; 2300 sat over his mouth)
  // `captions --size` sizes captions already on, for a run that added them and stopped before sizing (259)
  async captions(size) {
    if (await textTrack('Bold: Two words') && size !== '--size') { console.log('captions already on; leaving them'); return; }
    if (!(await textTrack('Bold: Two words'))) {
    await panel('Captions');
    await p.locator('input[placeholder="Search captions"]').fill('Bold'); await wait(1200);
    // the preset applies from its preview tile, which sits just above its name
    const lab = await p.evaluate(() => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim() === 'Bold: Two words' && e.getBoundingClientRect().x > 1235); e.scrollIntoView({ block: 'center' }); for (const el of [document.scrollingElement, document.body, document.documentElement]) if (el) el.scrollTop = 0; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y }; });
    await wait(400); await p.mouse.click(1372, lab.y - 45);
    }
    // the track can take well over three seconds to appear on a long take (259), so it is waited for
    let t = null; for (let i = 0; i < 20 && !t; i++) { await wait(1000); t = await textTrack('Bold: Two words'); }
    if (!t) throw new Error('captions not added');
    await p.mouse.click(t.x + 40, t.y + t.h / 2); await wait(600);
    await panel('Properties');
    // a caption track below the timeline's fold is not selected by that click and the panel shows the scene (264), so
    // the layer is picked from the Layers list instead
    if ((await readField('W')) === null) {
      const row = await p.evaluate(() => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim() === 'Bold: Two words' && e.getBoundingClientRect().x > 1235); if (!e) return null; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
      if (row) { await p.mouse.click(row[0], row[1]); await wait(1200); }
    }
    await field('W', s(600)); await field('H', s(130));
    if ((await readField('W')) !== String(s(600))) { // aspect locked: unlock and set again
      const h = await heading('Size and position'); await p.mouse.click(1487, h.y + 80); await wait(400);
      await field('W', s(600)); await field('H', s(130));
    }
    if ((await readField('W')) !== String(s(600))) { // after the unlock a double click left W at 93 (253, 7 Oct 2026); a single click on the input itself takes
      const i = await p.evaluate(() => { const e = [...document.querySelectorAll('input')].filter(i => i.getBoundingClientRect().x > 1235)[3]; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
      await p.mouse.click(i[0], i[1]); await p.keyboard.press('Meta+a'); await p.keyboard.type(String(s(600))); await p.keyboard.press('Enter'); await wait(800);
    }
    await field('X', s(1080)); await field('Y', s(2480));
    console.log('captions', JSON.stringify({ W: await readField('W'), H: await readField('H'), X: await readField('X'), Y: await readField('Y') }));
  },
  // the cover line as a text layer, 0 to 5s: Lato Bold 120, W 1800, centre 1080, 900, shadow on
  // a line that wraps to three rows at 1800 takes a wider box: cover "<line>" 1960
  async cover(line, w = 1800) {
    await fit(); await seek(0);
    if (!(await textTrack(line.slice(0, 12)))) {
    await panel('Elements');
    // "Text" is both the section heading and the first tile; the tile is the lower one
    const tile = await p.evaluate(() => { const t = [...document.querySelectorAll('div,span')].filter(e => e.children.length === 0 && e.textContent.trim() === 'Text' && e.getBoundingClientRect().x > 1235).map(e => e.getBoundingClientRect()).sort((a, z) => a.y - z.y); const r = t[1] || t[0]; return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    const before = (await p.evaluate(() => document.querySelectorAll('[data-testid="timeline-track"]').length));
    await p.mouse.click(tile.x, tile.y); await wait(1500);
    if ((await p.evaluate(() => document.querySelectorAll('[data-testid="timeline-track"]').length)) <= before) throw new Error('no text layer was added');
    const box = await p.evaluate(() => { const c = [...document.querySelectorAll('canvas')].map(c => c.getBoundingClientRect()).filter(r => r.width > 100 && r.x > 700 && r.y < 600).sort((a, z) => z.width * z.height - a.width * a.height)[0]; return { x: c.x + c.width / 2, y: c.y + c.height / 2 }; });
    await p.mouse.dblclick(box.x, box.y); await wait(700);
    const editing = await p.evaluate(() => { const a = document.activeElement; return a && a.isContentEditable && a.getAttribute('aria-label') !== 'Project Transcript'; });
    if (!editing) throw new Error('could not edit the new text layer');
    await p.keyboard.press('Meta+a'); await p.keyboard.insertText(line); await wait(400);
    }
    await selectLayer(line);
    // the Text section: font (Lato is the default), weight dropdown, Size field
    const tx = await heading('Text');
    const fontName = await p.evaluate(y => [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.getBoundingClientRect().x > 1235 && Math.abs(e.getBoundingClientRect().y - y - 40) < 15)?.textContent.trim(), tx.y);
    if (fontName !== 'Lato') { await p.mouse.click(1440, tx.y + 40); await wait(600); await p.keyboard.type('Lato'); await wait(900); await clickText('Lato', { minX: 1235, last: true }); await wait(800); }
    await p.mouse.click(1340, tx.y + 80); await wait(700);
    const opt = p.getByRole('option', { name: 'Bold', exact: true });
    if (await opt.count()) await opt.first().click(); else await clickText('Bold', { minX: 1235 });
    await wait(700);
    await field('Size', 120);
    // width is locked in auto-width mode; the middle of the three mode buttons is fixed width
    const sp = await heading('Size and position'); await p.mouse.click(1410, sp.y + 120); await wait(600);
    await field('W', s(+w)); await field('X', s(1080)); await field('Y', s(900));
    // shadow on, read from the switch so a rerun does not toggle it back off
    await clickText('Effects', { minX: 700 });
    const sw = p.locator('[data-testid="effect-row-shadow"] [role="switch"]:visible').first();
    if ((await sw.getAttribute('aria-checked')) !== 'true') { await sw.click(); await wait(600); }
    console.log('shadow', await sw.getAttribute('aria-checked'));
    await p.keyboard.press('Escape'); await wait(400);
    // trim to 5.0s: coarse with the whole layer on screen, then fine zoomed in
    const L = line.slice(0, 12);
    // a track's edge only drags once the track is selected
    const pick = async t => { await p.mouse.click(Math.max(t.x, 20) + 15, t.y + t.h / 2); await wait(500); };
    let r = await fit(); let t = await textTrack(L);
    if (t.x + t.w - (r.x0 + 5 * r.pps) > 3) { await pick(t); await drag(t.x + t.w - 2, t.y + t.h / 2, r.x0 + 5 * r.pps, t.y + t.h / 2); }
    r = await focus(5); t = await textTrack(L);
    if (Math.abs(t.x + t.w - (r.x0 + 5 * r.pps)) > 1) { await pick(t); t = await textTrack(L); await drag(t.x + t.w - 2, t.y + t.h / 2, r.x0 + 5 * r.pps, t.y + t.h / 2); }
    t = await textTrack(L); r = await ruler();
    await selectLayer(line);
    console.log('cover ends at', ((t.x + t.w - r.x0) / r.pps).toFixed(2), 's; size', await readField('Size'), 'W', await readField('W'), 'Y', await readField('Y'));
  },
  // the hook zoom: 100 to 110% from 0 to <end>, back to 100% at <next> (the start of row 2)
  async zoomhook(end, next) {
    // the slow push in over row 1: 100% at 0 to 110% at the end of row 1 with no easing, then back to 100% over 0.1s
    // as row 2 starts. Each Zoom and pan has its own Start and End (Animation settings) and two keyframe diamonds; a new
    // zoom's end diamond comes up at Descript's default, about 140% and off centre, and a zoom added with the playhead
    // inside another replaces it, so the reset is added with the playhead clear and all four diamonds are set (249, 5 Oct 2026)
    // Start and End are typed to a tenth of a second, so every time is rounded first and the diamonds are clicked where
    // they really sit; a click that misses a diamond leaves the last keyframe selected and edits that one instead
    next = Math.round(+next * 10) / 10; end = Math.floor(+end * 10) / 10;
    if (next - end < 0.2) { end = Math.round((next - 0.2) * 10) / 10; console.log('rows abut; zoom ends at', end); }
    await commands.unzoom();
    const back = Math.round((next + 0.1) * 10) / 10;
    // each zoom's diamonds are set straight after it goes on, because once a later zoom is the selected one the earlier
    // zoom's diamonds stop taking a click (IMG_6003, 8 Nov 2026); zoomat is the proof, not a read back through the diamonds
    await addZoom(0, end, 'None', next + 1.5);
    for (const [sec, w] of [[0, zw(2160)], [end, zw(2376)]]) console.log('key', sec, await key(sec, w));
    await addZoom(next, back, undefined, next + 1.5);
    for (const [sec, w] of [[next, zw(2376)], [back, zw(2160)]]) console.log('key', sec, await key(sec, w));
  },
  // the punch in and out (finish-reel step 6b): a three-frame snap to tight at <at> and back to full frame at <out>, each a Zoom
  // and pan 0.1s long (Descript's shortest) from one width to the other, held between; 2484 is 115 percent of 2160, right for
  // footage shot close (259, 11 Oct 2026, read 100, 115, 115, 100 with zoomat). Never unzooms, so it runs after zoomhook,
  // once per TIGHT row: node descript.mjs punch <at> <out> [width]
  async punch(at, out, w = String(zw(2484))) {
    at = Math.round(+at * 10) / 10; out = Math.round(+out * 10) / 10;
    const a2 = Math.round((at + 0.1) * 10) / 10, o2 = Math.round((out + 0.1) * 10) / 10;
    if (out - at < 0.5) { console.log('row too short to punch'); return; }
    // each zoom is added with the playhead just after it, inside the same paragraph clip of the script, not midway: on 259 a
    // zoom out added from the middle of a row that crossed a paragraph boundary held at 196 percent and its diamonds could not
    // be selected, and had to be deleted from the Animation list (11 Oct 2026)
    await addZoom(at, a2, 'None', a2 + 0.3);
    await addZoom(out, o2, 'None', o2 + 0.3);
    for (const [sec, ww] of [[at, zw(2160)], [a2, +w], [out, +w], [o2, zw(2160)]]) console.log('key', sec, await key(sec, ww));
    for (const sec of [at, a2, out, o2]) console.log('read back', sec, await key(sec));
  },
  // a slow push in on a line other than the hook, the zoomhook move at any time (302, where row 5 says "the slow zoom in"):
  // 100% at <from> to <w> at <to> with no easing, held 0.2s (two zooms' diamonds on one moment cannot both be set, the reason
  // zoomhook keeps 0.2s between them), then back to full frame over 0.1s. Never unzooms, so it runs after zoomhook, and every
  // time up to 0.5s past <to> sits inside one paragraph clip, a quarter second clear of its edges: node descript.mjs push <from> <to> [width] [hold]
  // [hold] holds longer than 0.2s, where the line ends on a clip edge and the way back has to wait a quarter second past it
  async push(from, to, w = String(zw(2376)), holdFor = '0.2') {
    from = Math.round(+from * 10) / 10; to = Math.round(+to * 10) / 10;
    const hold = Math.round((to + +holdFor) * 10) / 10, back = Math.round((hold + 0.1) * 10) / 10;
    if (to - from < 1) { console.log('too short to push'); return; }
    // each zoom's diamonds are set straight after it goes on, as in zoomhook; zoomat is the proof
    await addZoom(from, to, 'None', back + 0.2);
    for (const [sec, ww] of [[from, zw(2160)], [to, +w]]) console.log('key', sec, await key(sec, ww));
    await addZoom(hold, back, 'None', back + 0.2);
    for (const [sec, ww] of [[hold, +w], [back, zw(2160)]]) console.log('key', sec, await key(sec, ww));
  },
  // one 0.1s zoom step from <fromW> to <toW> at <sec>, added from just after it: node descript.mjs zoomstep <sec> <fromW> <toW>;
  // the way a punch's in or out is redone alone. Keep <sec> clear of a paragraph clip's edge by a quarter second or more,
  // because a click on a diamond sitting on the edge grabs the clip instead (259, 57.6 against an edge at 57.72)
  async zoomstep(sec, fromW, toW) {
    sec = Math.round(+sec * 10) / 10; const s2 = Math.round((sec + 0.1) * 10) / 10;
    await addZoom(sec, s2, 'None', s2 + 0.3);
    // widths are written for 2160 like every position here and scaled by DESCRIPT_FRAME_W; unscaled, 2484 on Liv's 1080 by
    // 1920 IMG_6091 set 230 percent and its click edited the hook's first diamond (20 Nov 2026)
    for (const [t, ww] of [[sec, s(+fromW)], [s2, s(+toW)]]) console.log('key', t, await key(t, ww));
  },
  // set one zoom keyframe's width, centred, or read it with no width: node descript.mjs zkey <sec> [width]; the repair when a
  // punch or zoomhook run stops partway and leaves a diamond at Descript's default of about 140 percent off centre
  async zkey(sec, w) { await fit(); await selectScript(); console.log('key', +sec, await key(+sec, w === undefined ? undefined : s(+w))); },
  // a Click Match at 50% on each card's first frame: node descript.mjs clicks <cardId> [<cardId> ...]
  async clicks(...cards) {
    for (const card of cards) {
      const sec = await measure(card);
      await panel('Media'); await clickText('Stock', { minX: 1235 }).catch(() => {});
      const au = p.locator('[data-testid="media-pane-audio-tab"]');
      if ((await au.getAttribute('aria-checked')) !== 'true') { await au.click(); await wait(800); }
      const s = p.locator('input[placeholder="Search stock media"]'); await s.fill(''); await s.fill('Click Match'); await s.press('Enter'); await wait(2500);
      const r = await focus(sec); const c = await safeBox(card);
      const before = new Set((await clips()).map(x => x.id));
      const it = await p.evaluate(() => { const e = [...document.querySelectorAll('div,span')].find(e => e.children.length === 0 && e.textContent.trim() === 'Click Match' && e.getBoundingClientRect().x > 1235); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
      if (!it) { console.log('Click Match not in the stock results'); return; }
      await drag(it.x + it.width / 2, it.y + it.height / 2, c.x + 6, c.y + c.height + 20); await wait(6000);
      const added = (await clips()).filter(x => !before.has(x.id));
      if (added.length !== 1) { console.log('expected one new clip, got', JSON.stringify(added)); return; }
      const id = added[0].id;
      await commands.move(id, sec.toFixed(3));
      await commands.vol(id, '50');
      const t = await selectedTitle(); if (!String(t).startsWith('Click Mat')) { console.log('WRONG SOUND added:', t, id); return; }
      console.log('card', card, 'at', sec.toFixed(3), 'click', id);
    }
  },
  // fix a word's spelling in the transcript, which changes the caption and not the audio: correct judgment judgement
  // the Correct button is on the toolbar a mouse drag brings up; a double-click selection shows none, and typing over a
  // selection opens Regenerate, the paid AI voice, so nothing is ever typed into the script itself.
  // A block key from `transcript` as the third argument picks the paragraph, for a word that also sits in an earlier one
  // ("than" in "rather than" before "than the methods", 278) or a paragraph off screen, which renders as a skeleton
  async correct(from, to, key) {
    if (key) { await p.evaluate(k => document.querySelector(`[data-block=true][data-block-key="${k}"]`)?.scrollIntoView({ block: 'center' }), key); await wait(800); }
    // scroll once, then measure without scrolling again, or the drag lands mid-scroll on the next paragraph (258)
    const find = scroll => p.evaluate(([w, scroll, key]) => {
      const blk = [...document.querySelectorAll('[aria-label="Project Transcript"] [data-block=true]')].find(b => (!key || b.dataset.blockKey === key) && new RegExp('(^|[^A-Za-z0-9\'])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9\'])').test(b.innerText));
      if (!blk) return null;
      if (scroll) blk.scrollIntoView({ block: 'center' });
      // a word is matched whole, so "is" is never found inside "this" or "his" (336, 23 Nov 2026, "which is" to "which is great")
      const at = (t) => { if (!t) return -1; const m = new RegExp('(^|[^A-Za-z0-9\'])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9\'])').exec(t); return m ? m.index + m[1].length : -1; };
      for (const s of blk.querySelectorAll('[data-text=true]')) { const n = s.firstChild, i = at(n?.textContent); if (i >= 0) {
        const rg = document.createRange(); rg.setStart(n, i); rg.setEnd(n, i + w.length); const r = rg.getBoundingClientRect();
        const f = blk.querySelector('[data-text=true]').getBoundingClientRect();
        return { x1: r.x + 1, x2: r.x + r.width - 1, y: r.y + r.height / 2, fx: f.x, fy: f.y + f.height / 2 }; } }
    }, [from, scroll, key]);
    if (!(await find(true))) { console.log(`"${from}" not in the transcript`); return; }
    await wait(1200); let r = await find(false);
    // a selection left from an earlier try keeps its floating toolbar over the line below it, where the drag then lands (258);
    // a plain click on transcript text puts the caret there, which clears the toolbar and edits nothing; the point is checked
    // to be transcript text, never the toolbar, whose Correct and Regenerate buttons a click must not reach. The click goes at the
    // paragraph's first word, not the phrase: the caret's word is split into a span of its own, so a phrase clicked on is no
    // longer found whole (312, 6 Nov 2026, "Claude MD" to "CLAUDE.md")
    const free = await p.evaluate(({ x, y }) => { for (const [dx, dy] of [[2, 0], [2, -32], [2, -64], [2, 32]]) { const e = document.elementFromPoint(x + dx, y + dy); if (e && e.closest('[aria-label="Project Transcript"] [data-block=true]') && !e.closest('button')) return { x: x + dx, y: y + dy }; } return null; }, { x: r.fx, y: r.fy });
    if (!free) { console.log('the transcript is covered where the word sits; reload the page and run again'); return; }
    await p.mouse.click(free.x, free.y); await wait(800); r = await find(false);
    if (!r) { console.log(`"${from}" not found whole after the click; correct it a word at a time`); return; }
    await p.mouse.move(r.x1, r.y); await p.mouse.down(); await p.mouse.move(r.x2, r.y, { steps: 8 }); await p.mouse.up(); await wait(1200);
    const sel = await p.evaluate(() => window.getSelection().toString());
    if (sel.trim() !== from) { console.log('selected', JSON.stringify(sel), 'not', from); return; }
    await p.getByRole('button', { name: 'Correct', exact: true }).first().click(); await wait(900);
    if (!(await p.evaluate(() => document.activeElement?.tagName === 'TEXTAREA'))) { console.log('the Correct box did not open'); return; }
    await p.keyboard.press('Meta+a'); await p.keyboard.insertText(to); await wait(300);
    await p.getByRole('button', { name: 'Correct', exact: true }).last().click(); await wait(1500);
    const now = await p.evaluate(w => [...document.querySelectorAll('[aria-label="Project Transcript"] [data-block=true]')].some(b => b.innerText.includes(w)), to);
    console.log('corrected', from, '->', to, now, (await timecode()).total);
  },
  // Studio Sound on the script clip (spends credits, so only when Oli has said to), read back from its switch
  async studio() {
    await selectScript(); await panel('Properties'); await wait(600);
    const sw = p.locator('[data-testid="effect-row-studio sound"] [role="switch"]').first();
    if (await sw.count() && (await sw.getAttribute('aria-checked')) === 'true') { console.log('studio sound already on'); return; }
    await panel('AI Tools'); await clickText('Studio Sound', { minX: 1235 });
    for (let i = 0; i < 40 && !(await sw.count()); i++) await wait(1500);
    await selectScript(); await panel('Properties'); await wait(800);
    console.log('studio sound', await sw.getAttribute('aria-checked'));
  },
  // every paragraph of the transcript as it stands, with its start, for reading takes against the script; read only
  async transcript() {
    for (const [t, x] of await fullTranscript()) console.log(`${t}\t${x.replace(/\s*\u{1F4CD}\s*/gu, ' ').replace(/\s+/g, ' ').trim()}`);
  },
  // before cutting a take where Oli reworded lines: his last full take of each row, read from the page, as a draft
  // of the "You said (as recorded, best takes)" column; rows under 50% are the ones to read against the take
  async draft(file, head) {
    const paras = (await fullTranscript()).map(([, t]) => t.replace(/\s*\u{1F4CD}\s*/gu, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const r of draftRows(paras, scriptRows(file, head))) console.log(`${r.row}\t${r.score}%\t${r.takes} take${r.takes === 1 ? '' : 's'}\t${r.said ?? '(not found)'}`);
  },
  // the Script's width at each moment, read from its panel, which shows the in-between value while a zoom plays;
  // 2160 is full frame and 2376 is 110 percent. Steadier than measuring frames when the preview is small or the wall plain
  async zoomat(...ts) {
    for (const t of ts) {
      await fit(); await seek(+t); await selectScript(); await panel('Properties'); await wait(500);
      const w = +(await readField('W'));
      console.log(t, 'W', w, `${Math.round(w / (FW / 100))}%`, 'at', (await timecode()).now);
    }
  },
  // the closing check: gaps, duration, transcript against the script rows, then frames
  async check(file, head, ...ts) {
    await fit(); const g = (await gaps()).map(x => x.s);
    const rows = scriptRows(file, head).map(tok).flat().map(x => x.w);
    const T = (await fullTranscript()).flatMap(([, t]) => tok(t).map(x => x.w));
    const diff = wordDiff(rows, T);
    console.log('duration', (await timecode()).total, '| gaps', JSON.stringify(g), '| words', diff.length ? `${diff.length} differences from the script` : 'match the script');
    for (const [x, y] of diff) console.log(`  script "${x}"  said "${y}"`);
    if (ts.length) await commands.frames(...ts);
  },

};

if (!commands[cmd]) console.log('commands:', Object.keys(commands).join(', '));
else await commands[cmd](...args);
await b.close().catch(() => {});
