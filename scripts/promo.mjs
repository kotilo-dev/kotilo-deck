#!/usr/bin/env node
// Promo video for the Kotilo YouTube channel, recorded from the in-memory demo backend (`/?demo`).
//
//   pnpm promo              build, serve with `vite preview`, record, encode
//   pnpm promo --no-build   reuse an existing build/
//
// A "director" page (served by Playwright at /__promo, same origin as the deck) holds the deck in iframes
// inside a rounded window, animates the camera and captions with CSS, and Playwright drives the deck
// (workspace swipes, theme changes, edit mode, approving an agent action). Chrome's screencast (CDP) hands
// over every painted frame as a JPEG with a timestamp; ffmpeg turns them into a constant 30 fps H.264 MP4.
//
// Writes promo-out/ (git-ignored; build/ is wiped by every build): kotilo-deck-promo.mp4 (1920×1080, no audio), thumbnail.png (1920×1080), thumbnail-1280.png and
// scenes.txt (scene start times, usable as YouTube chapters). Needs ffmpeg on PATH. Add music afterwards:
//   ffmpeg -i kotilo-deck-promo.mp4 -i music.mp3 -map 0:v -map 1:a -c:v copy -c:a aac -b:a 192k \
//     -af "afade=t=in:d=0.5,afade=t=out:st=<length-2.5>:d=2.5" -shortest kotilo-deck-promo-music.mp4
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

/** @typedef {import('playwright').Page} Page */
/** @typedef {import('playwright').Frame} Frame */

const ROOT = resolve(import.meta.dirname, '..');
const OUT = join(ROOT, 'promo-out');
const FRAMES = join(OUT, 'frames');
const VITE = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const FONTS = join(ROOT, 'node_modules', '@fontsource');
/** Thursday morning, Istanbul, a few seconds before the minute turns (the clocks tick over on camera). */
const CLOCK = new Date('2026-11-05T10:41:20+03:00');
const W = 1920;
const H = 1080;
const FPS = 30;

const args = new Set(process.argv.slice(2));
const log = (/** @type {unknown[]} */ ...a) => console.log('[promo]', ...a);

/** @param {string} cmd @param {string[]} argv */
function run(cmd, argv) {
	/** @type {Promise<void>} */
	const done = new Promise((ok, fail) => {
		const p = spawn(cmd, argv, { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
		p.on('exit', (code) => (code === 0 ? ok() : fail(new Error(`${cmd} ${argv.join(' ')} exited with ${code}`))));
		p.on('error', fail);
	});
	return done;
}

/** @returns {Promise<number>} */
function freePort() {
	return new Promise((ok, fail) => {
		const srv = createServer();
		srv.unref();
		srv.on('error', fail);
		srv.listen(0, '127.0.0.1', () => {
			const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
			srv.close(() => ok(port));
		});
	});
}

async function startPreview() {
	const port = await freePort();
	const proc = spawn(process.execPath, [VITE, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
		cwd: ROOT,
		stdio: ['ignore', 'ignore', 'inherit']
	});
	const base = `http://127.0.0.1:${port}`;
	for (let i = 0; i < 100; i++) {
		if (proc.exitCode !== null) throw new Error('vite preview exited early');
		try {
			if ((await fetch(base)).ok) return { base, stop: () => proc.kill() };
		} catch {
			// not up yet
		}
		await new Promise((r) => setTimeout(r, 200));
	}
	proc.kill();
	throw new Error('vite preview did not start');
}

// ── director page ──

/** Deck URLs, one iframe each, all loaded before recording starts. */
const DECKS = {
	glass: { q: 'theme=catppuccin-mocha&workspace=ops&look=glass', w: W, h: H },
	plain: { q: 'theme=catppuccin-mocha&workspace=focus', w: W, h: H },
	agents: { q: 'theme=tokyo-night&workspace=agents', w: W, h: H },
	seven: { q: 'theme=catppuccin-mocha&workspace=full', w: 1024, h: 600 },
	portrait: { q: 'theme=tokyo-night&workspace=full', w: 1080, h: 1920 }
};

const ICON = readFileSync(join(ROOT, 'app-icon.svg'), 'utf8').replace(/width="1024" height="1024"/, 'width="100%" height="100%"');

const DIRECTOR = /* html */ `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Kotilo Deck promo</title><style>
@font-face { font-family: Inter; font-weight: 400; src: url(/__promo/f/inter-latin-400-normal.woff2); }
@font-face { font-family: Inter; font-weight: 600; src: url(/__promo/f/inter-latin-600-normal.woff2); }
@font-face { font-family: Inter; font-weight: 800; src: url(/__promo/f/inter-latin-800-normal.woff2); }
@font-face { font-family: Mono; font-weight: 500; src: url(/__promo/f/jetbrains-mono-latin-500-normal.woff2); }
* { box-sizing: border-box; }
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: #0b0b13; }
body { font-family: Inter, sans-serif; color: #cdd6f4; -webkit-font-smoothing: antialiased; }
#bg { position: absolute; inset: 0;
	background: radial-gradient(1100px 700px at 15% 0%, rgba(137,180,250,.18), transparent 60%),
		radial-gradient(1000px 800px at 95% 100%, rgba(203,166,247,.16), transparent 60%), #0b0b13; }
/* The "screen": a rounded window the camera moves inside. */
#view { position: absolute; left: 192px; top: 196px; width: 1536px; height: 864px; border-radius: 22px; overflow: hidden;
	box-shadow: 0 40px 120px rgba(0,0,0,.65), 0 0 0 1px rgba(255,255,255,.09); background: #11111b;
	opacity: 0; transform: translateY(60px) scale(.97); transition: opacity .9s ease, transform 1.1s cubic-bezier(.2,.8,.2,1); }
#view.on { opacity: 1; transform: none; }
.deck { position: absolute; left: 0; top: 0; transform-origin: 0 0; opacity: 0; transition: opacity .7s ease; }
.deck.on { opacity: 1; }
.deck iframe { display: block; border: 0; width: 100%; height: 100%; }
/* Captions above the window. */
#cap { position: absolute; left: 192px; right: 192px; top: 46px; height: 140px; }
#cap .k { font: 500 21px/1 Mono, monospace; letter-spacing: .14em; text-transform: uppercase; color: #89b4fa; }
#cap .t { margin-top: 18px; font-weight: 800; font-size: 58px; line-height: 1.05; letter-spacing: -.02em; color: #f5f7ff; }
#cap .t em { font-style: normal; background: linear-gradient(90deg, #89b4fa, #cba6f7); -webkit-background-clip: text; color: transparent; }
#cap > div { opacity: 0; transform: translateY(18px); transition: opacity .55s ease, transform .7s cubic-bezier(.2,.8,.2,1); }
#cap.on > div { opacity: 1; transform: none; }
#cap.on .t { transition-delay: .08s; }
/* Device scene. */
#devices { position: absolute; inset: 0; opacity: 0; transition: opacity .8s ease; }
#devices.on { opacity: 1; }
.dev { position: absolute; border-radius: 26px; padding: 16px; background: #05050a;
	box-shadow: 0 40px 100px rgba(0,0,0,.7), 0 0 0 1px rgba(255,255,255,.1) inset; transform: translateY(40px); transition: transform 1.1s cubic-bezier(.2,.8,.2,1); }
#devices.on .dev { transform: none; }
#devices.on .dev.late { transition-delay: .25s; }
.dev .scr { position: relative; overflow: hidden; border-radius: 10px; }
.dev .scr .deck { opacity: 1; }
.dev .label { position: absolute; left: 0; right: 0; bottom: -54px; text-align: center; font: 500 20px Mono, monospace; color: #9399b2; }
/* Full-screen cards (intro, outro). */
.card { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center;
	opacity: 0; transition: opacity .8s ease; pointer-events: none; }
.card.on { opacity: 1; }
.logo { width: 150px; height: 150px; border-radius: 34px; overflow: hidden; box-shadow: 0 30px 80px rgba(137,180,250,.25);
	transform: scale(.6) rotate(-12deg); opacity: 0; transition: transform 1.2s cubic-bezier(.2,1.4,.3,1), opacity .6s ease; }
.card.on .logo { transform: none; opacity: 1; }
.word { margin-top: 44px; font-weight: 800; font-size: 104px; letter-spacing: -.035em; color: #f5f7ff; }
.word span { background: linear-gradient(90deg, #89b4fa, #cba6f7); -webkit-background-clip: text; color: transparent; }
.sub { margin-top: 20px; font-weight: 400; font-size: 36px; color: #a6adc8; }
.card .word, .card .sub, .card .row, .card .url { opacity: 0; transform: translateY(24px); transition: opacity .7s ease, transform .9s cubic-bezier(.2,.8,.2,1); }
.card.on .word { opacity: 1; transform: none; transition-delay: .25s; }
.card.on .sub { opacity: 1; transform: none; transition-delay: .5s; }
.card.on .row { opacity: 1; transform: none; transition-delay: .75s; }
.card.on .url { opacity: 1; transform: none; transition-delay: 1s; }
.row { margin-top: 44px; display: flex; gap: 18px; }
.pill { padding: 14px 26px; border-radius: 999px; font: 600 26px Inter; color: #cdd6f4; background: rgba(255,255,255,.06); box-shadow: 0 0 0 1px rgba(255,255,255,.12) inset; }
.url { margin-top: 48px; font: 500 34px Mono, monospace; color: #89b4fa; }
.url small { display: block; margin-top: 14px; font-size: 22px; color: #7f849c; }
/* Pointer shown for clicks (the screencast has no cursor). */
#ptr { position: absolute; left: 0; top: 0; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
	background: rgba(245,247,255,.35); box-shadow: 0 0 0 3px rgba(245,247,255,.9), 0 6px 18px rgba(0,0,0,.45);
	opacity: 0; transition: transform .6s cubic-bezier(.3,.7,.2,1), opacity .3s ease; z-index: 10; pointer-events: none; }
#ptr.on { opacity: 1; }
#ptr.tap { animation: tap .35s ease; }
@keyframes tap { 50% { scale: .7; background: rgba(137,180,250,.8); } }
#black { position: absolute; inset: 0; background: #000; opacity: 1; transition: opacity .8s ease; z-index: 20; pointer-events: none; }
#black.off { opacity: 0; }
/* Thumbnail layout (1280×720 crop of the stage). */
body.thumb #cap, body.thumb #devices, body.thumb .card { display: none; }
</style></head><body>
<div id="bg"></div>
<div id="cap"><div class="k"></div><div class="t"></div></div>
<div id="view">
	${['glass', 'plain', 'agents'].map((id) => `<div class="deck" id="${id}" style="width:${W}px;height:${H}px"><iframe src="/?demo&${DECKS[/** @type {keyof typeof DECKS} */ (id)].q}"></iframe></div>`).join('')}
</div>
<div id="devices">
	<div class="dev" style="left:180px;top:300px"><div class="scr" style="width:1024px;height:600px">
		<div class="deck" id="seven" style="width:1024px;height:600px"><iframe src="/?demo&${DECKS.seven.q}"></iframe></div></div>
		<div class="label">7" USB display · 1024×600</div></div>
	<div class="dev late" style="left:1330px;top:214px"><div class="scr" style="width:432px;height:768px">
		<div class="deck" id="portrait" style="width:1080px;height:1920px;transform:scale(.4)"><iframe src="/?demo&${DECKS.portrait.q}"></iframe></div></div>
		<div class="label">Portrait · tablet over Wi-Fi</div></div>
</div>
<div class="card" id="intro">
	<div class="logo">${ICON}</div>
	<div class="word">Kotilo <span>Deck</span></div>
	<div class="sub">A dashboard for your second screen.</div>
</div>
<div class="card" id="outro">
	<div class="logo">${ICON}</div>
	<div class="word">Kotilo <span>Deck</span></div>
	<div class="sub">Free and open source.</div>
	<div class="row"><span class="pill">Windows</span><span class="pill">Linux</span><span class="pill">MIT licence</span></div>
	<div class="url">kotilo.dev<small>github.com/kotilo-dev/kotilo-deck</small></div>
</div>
<div id="ptr"></div>
<div id="black"></div>
<script>
const $ = (s) => document.querySelector(s);
const VIEW = { w: 1536, h: 864 };
window.P = {
	on: (sel, yes = true) => $(sel).classList.toggle('on', yes),
	black: (yes) => $('#black').classList.toggle('off', !yes),
	caption(k, t) {
		const c = $('#cap');
		c.classList.remove('on');
		setTimeout(() => { c.querySelector('.k').textContent = k; c.querySelector('.t').innerHTML = t; if (k || t) c.classList.add('on'); }, c.dataset.used ? 380 : 0);
		c.dataset.used = '1';
	},
	/** Frame deck rect r (deck px) inside the window over ms milliseconds. */
	frame(id, r, ms, pad = 0) {
		const el = $('#' + id);
		const box = { x: pad, y: pad, w: VIEW.w - 2 * pad, h: VIEW.h - 2 * pad };
		const k = Math.min(box.w / r.w, box.h / r.h);
		const x = box.x + (box.w - k * r.w) / 2 - k * r.x;
		const y = box.y + (box.h - k * r.h) / 2 - k * r.y;
		el.style.transition = 'opacity .7s ease, transform ' + ms + 'ms cubic-bezier(.45,0,.2,1)';
		el.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + k + ')';
	},
	pointer(x, y, show = true) {
		const p = $('#ptr');
		p.classList.toggle('on', show);
		p.style.transform = 'translate(' + x + 'px,' + y + 'px)';
	},
	tap() { const p = $('#ptr'); p.classList.remove('tap'); void p.offsetWidth; p.classList.add('tap'); }
};
for (const id of ['glass', 'plain', 'agents']) P.frame(id, { x: 0, y: 0, w: ${W}, h: ${H} }, 0);
</script>
</body></html>`;

// ── recording ──

/** @param {Page} page */
async function recorder(page) {
	const cdp = await page.context().newCDPSession(page);
	/** @type {{ file: string; ts: number }[]} */
	const frames = [];
	cdp.on('Page.screencastFrame', (f) => {
		const file = join(FRAMES, `${String(frames.length).padStart(5, '0')}.jpg`);
		writeFileSync(file, Buffer.from(f.data, 'base64'));
		frames.push({ file, ts: /** @type {number} */ (f.metadata.timestamp) });
		cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
	});
	const t0 = Date.now();
	await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 94, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
	return {
		elapsed: () => (Date.now() - t0) / 1000,
		async stop() {
			await cdp.send('Page.stopScreencast');
			return frames;
		}
	};
}

/** @param {{ file: string; ts: number }[]} frames @param {number} tail seconds to hold the last frame */
async function encode(frames, tail) {
	if (frames.length < 10) throw new Error(`only ${frames.length} frames captured`);
	const lines = ['ffconcat version 1.0'];
	frames.forEach((f, i) => {
		const next = frames[i + 1]?.ts ?? f.ts + tail;
		lines.push(`file '${f.file.replaceAll('\\', '/')}'`, `duration ${Math.max(next - f.ts, 0.001).toFixed(6)}`);
	});
	// The concat demuxer needs the last entry repeated for its duration to count.
	lines.push(`file '${frames.at(-1)?.file.replaceAll('\\', '/')}'`);
	const list = join(OUT, 'frames.ffconcat');
	writeFileSync(list, lines.join('\n'));
	const out = join(OUT, 'kotilo-deck-promo.mp4');
	await run('ffmpeg', [
		'-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
		'-vf', `fps=${FPS},scale=${W}:${H}:flags=lanczos,format=yuv420p`,
		'-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-profile:v', 'high', '-tune', 'animation',
		'-movflags', '+faststart', '-r', String(FPS), out
	]);
	return out;
}

/** Waits until every deck iframe has rendered its widgets. @param {Page} page */
async function decksReady(page) {
	for (const id of Object.keys(DECKS)) {
		const frame = await deck(page, id);
		await frame.waitForSelector('[data-instance]', { timeout: 30_000 });
		await frame.waitForFunction(
			() => ![...document.querySelectorAll('[data-instance] [aria-busy="true"]')].some((el) => el.checkVisibility()),
			null,
			{ timeout: 30_000 }
		);
	}
	await page.evaluate(() => document.fonts.ready);
}

/** @param {Page} page @param {string} id @returns {Promise<Frame>} */
async function deck(page, id) {
	const f = await (await page.locator(`#${id} iframe`).elementHandle())?.contentFrame();
	if (!f) throw new Error(`no frame for ${id}`);
	return f;
}

/** Bounding box of a deck element in deck pixels (inside its iframe, before the camera transform). */
/** @param {Frame} frame @param {string} sel */
async function rectIn(frame, sel) {
	return frame.locator(sel).first().evaluate((el) => {
		const r = el.getBoundingClientRect();
		return { x: r.x, y: r.y, w: r.width, h: r.height };
	});
}

const wait = (/** @type {Page} */ page, /** @type {number} */ s) => page.waitForTimeout(Math.round(s * 1000));

/** Moves the fake pointer onto an element, taps, and clicks it. @param {Page} page @param {import('playwright').Locator} loc */
async function tap(page, loc) {
	const box = await loc.boundingBox();
	if (!box) throw new Error('nothing to tap');
	const x = box.x + box.width / 2;
	const y = box.y + box.height / 2;
	await page.evaluate(([px, py]) => window.P.pointer(px, py), [x, y]);
	await wait(page, 0.7);
	await page.evaluate(() => window.P.tap());
	// A DOM click: mouse events aimed through the camera's CSS transform can miss inside the iframe.
	await loc.evaluate((el) => /** @type {HTMLElement} */ (el).click());
}

/** Deck shortcuts listen on the iframe's window, which never has focus here. */
/** @param {Frame} frame @param {{ key: string; ctrlKey?: boolean; altKey?: boolean }} init */
const key = (frame, init) =>
	frame.evaluate((i) => window.dispatchEvent(new KeyboardEvent('keydown', { ...i, bubbles: true, cancelable: true })), init);

/** Next workspace (Ctrl+Alt+→), waiting for the switch. @param {Frame} frame */
async function nextWorkspace(frame) {
	const current = () => document.querySelector('[aria-current="true"]')?.textContent?.trim() ?? '';
	const before = await frame.evaluate(current);
	await key(frame, { key: 'ArrowRight', ctrlKey: true, altKey: true });
	await frame.waitForFunction(
		(b) => (document.querySelector('[aria-current="true"]')?.textContent?.trim() ?? '') !== b,
		before
	);
}

/** @param {Page} page */
async function film(page) {
	/** @type {[number, string][]} */
	const scenes = [];
	const P = (/** @type {string} */ js) => page.evaluate(js);
	const cap = (/** @type {string} */ k, /** @type {string} */ t) => page.evaluate(([a, b]) => window.P.caption(a, b), [k, t]);
	const frameTo = (/** @type {string} */ id, /** @type {{x:number;y:number;w:number;h:number}} */ r, /** @type {number} */ ms, pad = 0) =>
		page.evaluate(([a, b, c, d]) => window.P.frame(a, b, c, d), /** @type {const} */ ([id, r, ms, pad]));
	const full = { x: 0, y: 0, w: W, h: H };
	const glass = await deck(page, 'glass');
	const plain = await deck(page, 'plain');
	const agents = await deck(page, 'agents');

	const rec = await recorder(page);
	const mark = (/** @type {string} */ name) => scenes.push([rec.elapsed(), name]);

	// 1. Intro card.
	mark('Kotilo Deck');
	await P(`P.black(false); P.on('#intro')`);
	await wait(page, 3.6);
	await P(`P.on('#intro', false)`);
	await wait(page, 0.6);

	// 2. Hero: the glass Ops workspace rises in.
	mark('Everything at a glance');
	await P(`P.on('#glass'); P.on('#view')`);
	await cap('Clock · Calendar · System · Media · Weather', 'Everything you glance at, <em>on one screen</em>.');
	await frameTo('glass', { x: 40, y: 30, w: W - 80, h: H - 60 }, 5200);
	await wait(page, 5.2);

	// 3. Widget close-ups (live sparklines, the next meeting, the player).
	mark('Widgets');
	await cap('System', 'CPU, memory and GPU, <em>live</em>.');
	await frameTo('glass', await rectIn(glass, '[data-instance="system-1"]'), 1300, 30);
	await wait(page, 3.2);
	await cap('Calendar', 'Your next meeting, <em>counting down</em>.');
	await frameTo('glass', await rectIn(glass, '[data-instance="calendar-1"]'), 1300, 30);
	await wait(page, 3.2);
	await cap('Media · Volume', 'Control what is <em>playing</em>.');
	const media = await rectIn(glass, '[data-instance="media-1"]');
	const volume = await rectIn(glass, '[data-instance="volume-1"]');
	await frameTo('glass', { x: media.x, y: media.y, w: volume.x + volume.w - media.x, h: media.h }, 1300, 30);
	await wait(page, 3.2);

	// 4. Workspaces.
	mark('Workspaces');
	await cap('Workspaces', 'A layout for <em>every part of your day</em>.');
	await frameTo('glass', full, 1200);
	await wait(page, 1.6);
	for (let i = 0; i < 3; i++) {
		await nextWorkspace(glass);
		await wait(page, 1.7);
	}

	// 5. Themes (plain look, the Focus workspace).
	mark('Themes');
	await P(`P.on('#plain'); P.on('#glass', false)`);
	await cap('31 themes', 'Match the colours <em>of your editor</em>.');
	await wait(page, 1.2);
	for (const theme of ['tokyo-night', 'nord', 'catppuccin-latte', 'dracula', 'gruvbox-dark', 'rose-pine', 'catppuccin-mocha']) {
		await plain.evaluate((t) => /** @type {any} */ (window).__kotiloDemo.setTheme(t), theme);
		await wait(page, 0.95);
	}

	// 6. Edit mode: remove a card, add another from the widget panel.
	mark('Edit mode');
	await cap('Edit mode', 'Snap widgets <em>onto the grid</em>.');
	await key(plain, { key: 'e' });
	await wait(page, 1.3);
	await tap(page, plain.locator('[data-instance="calendar-1"] .shield'));
	await wait(page, 0.5);
	await plain.locator('[data-instance="calendar-1"] .shield').press('Delete');
	await wait(page, 1.0);
	await tap(page, plain.getByRole('button', { name: 'Add widget' }).first());
	await wait(page, 1.0);
	await tap(page, plain.getByRole('button', { name: 'Media 4×2', exact: true }));
	await wait(page, 1.0);
	const close = plain.getByRole('button', { name: /close/i }).first();
	if (await close.isVisible()) await tap(page, close);
	await wait(page, 0.6);
	await tap(page, plain.getByRole('button', { name: 'Done' }));
	await page.evaluate(() => window.P.pointer(1700, 1000, false));
	await wait(page, 1.6);

	// 7. Agents: approve a pending action from the deck.
	mark('AI agents');
	await P(`P.on('#agents'); P.on('#plain', false)`);
	await cap('Kotilo desktop companion', 'Watch your AI agents. <em>Approve from the deck.</em>');
	await frameTo('agents', await rectIn(agents, '[data-instance="agents-1"]'), 1400, 40);
	await wait(page, 2.2);
	await tap(page, agents.getByRole('button', { name: /^Approve/ }).first());
	// The decision waits 4 s behind its Undo toast (APPROVALS-AND-SCALE §4.3); show that, then the result.
	await wait(page, 5.0);
	await page.evaluate(() => window.P.pointer(1700, 1000, false));
	await frameTo('agents', full, 1200);
	await wait(page, 1.6);

	// 8. Other screens.
	mark('Any screen');
	await P(`P.on('#view', false); P.on('#devices')`);
	await cap('Any screen', 'A 7-inch display, a portrait panel, <em>an old tablet</em>.');
	await wait(page, 4.6);

	// 9. Outro.
	mark('Download');
	await cap('', '');
	await P(`P.on('#devices', false)`);
	await wait(page, 0.5);
	await P(`P.on('#outro')`);
	await wait(page, 5.0);
	await P(`P.black(true)`);
	await wait(page, 1.0);

	const frames = await rec.stop();
	return { frames, scenes, length: rec.elapsed() };
}

/** YouTube thumbnail: the glass deck behind the wordmark. @param {Page} page */
async function thumbnail(page) {
	await page.evaluate(() => {
		const P = window.P;
		P.black(false);
		P.on('#devices', false);
		P.on('#outro', false);
		P.on('#view', true);
		P.on('#glass', true);
		P.on('#plain', false);
		P.on('#agents', false);
		P.caption('', '');
		P.frame('glass', { x: 0, y: 0, w: 1920, h: 1080 }, 0);
		P.on('#intro', true);
		const intro = /** @type {HTMLElement} */ (document.querySelector('#intro'));
		intro.style.background = 'linear-gradient(180deg, rgba(11,11,19,.55), rgba(11,11,19,.92))';
		intro.style.zIndex = '5';
	});
	await page.waitForTimeout(2500);
	await page.screenshot({ path: join(OUT, 'thumbnail.png'), scale: 'css', clip: { x: 0, y: 0, width: W, height: H } });
	await run('ffmpeg', ['-y', '-loglevel', 'error', '-i', join(OUT, 'thumbnail.png'), '-vf', 'scale=1280:720:flags=lanczos', join(OUT, 'thumbnail-1280.png')]);
}

const fmt = (/** @type {number} */ s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

async function main() {
	if (!args.has('--no-build')) {
		log('building');
		await run(process.execPath, [VITE, 'build', '--logLevel', 'warn']);
	}
	rmSync(OUT, { recursive: true, force: true });
	mkdirSync(FRAMES, { recursive: true });
	const server = await startPreview();
	log('serving', server.base);
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({
			viewport: { width: W, height: H },
			deviceScaleFactor: 1,
			reducedMotion: 'no-preference',
			locale: 'en-US',
			timezoneId: 'Europe/Istanbul',
			colorScheme: 'dark'
		});
		await context.clock.install({ time: CLOCK });
		const page = await context.newPage();
		page.on('pageerror', (e) => console.warn('[page error]', e.message));
		await page.route(`${server.base}/__promo`, (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: DIRECTOR }));
		await page.route(`${server.base}/__promo/f/*`, (r) => {
			const name = new URL(r.request().url()).pathname.split('/').pop() ?? '';
			const pkg = name.startsWith('inter') ? 'inter' : 'jetbrains-mono';
			r.fulfill({ contentType: 'font/woff2', body: readFileSync(join(FONTS, pkg, 'files', name)) });
		});
		await page.goto(`${server.base}/__promo`);
		await decksReady(page);
		await page.waitForTimeout(1500);
		log('recording');
		const { frames, scenes, length } = await film(page);
		log('frames', frames.length, 'in', length.toFixed(1), 's');
		await thumbnail(page);
		await context.close();
		const out = await encode(frames, 1 / FPS);
		const chapters = scenes.map(([t, name]) => `${fmt(t)} ${name}`).join('\n');
		writeFileSync(join(OUT, 'scenes.txt'), `Length: ${length.toFixed(1)} s\n\n${chapters}\n`);
		rmSync(FRAMES, { recursive: true, force: true });
		rmSync(join(OUT, 'frames.ffconcat'), { force: true });
		log('wrote', out, `${(statSync(out).size / 1024 / 1024).toFixed(1)} MB`, `${length.toFixed(1)} s`);
		console.log(chapters);
	} finally {
		await browser.close();
		server.stop();
	}
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
