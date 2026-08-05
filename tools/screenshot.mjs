#!/usr/bin/env node
/**
 * Headless capture harness for Cosmic Theme Park.
 *
 * Boots a Vite dev server, drives the game through `window.__COSMIC`, and
 * writes PNGs for a set of named vantage points. This is what the visual
 * review agents look at, so it must fail loudly rather than silently produce
 * a black frame.
 *
 *   node tools/screenshot.mjs --out shots --tag baseline
 *   node tools/screenshot.mjs --shots hero,night --width 1920 --height 1080
 */
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CHROME_PATH = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const flag = (name) => argv.includes(`--${name}`);

const OUT = resolve(arg('out', 'shots'));
const TAG = arg('tag', '');
const WIDTH = parseInt(arg('width', '1600'), 10);
const HEIGHT = parseInt(arg('height', '900'), 10);
const PORT = parseInt(arg('port', String(5300 + (process.pid % 400))), 10);
const SETTLE = parseInt(arg('settle', '2600'), 10);
/** In-game seconds to fast-forward before capturing, so the park is populated. */
const WARM = parseInt(arg('warm', '900'), 10);
/**
 * A single 1600x900 frame costs ~15s under SwiftShader with the full post
 * chain, so the default 30s screenshot timeout is far too tight.
 */
const SHOT_TIMEOUT = parseInt(arg('shotTimeout', '180000'), 10);

/**
 * Vantage points. Each entry drives the debug handle, waits, then captures.
 * `setup` runs in the page.
 */
const SHOTS = {
  hero: {
    desc: 'Wide establishing shot of the whole park at golden hour.',
    setup: (h) => {
      h.setTimeOfDay(0.72);
      h.focus(0, 0, 0, 165);
    },
  },
  midday: {
    desc: 'Mid-park three-quarter view under high sun.',
    setup: (h) => {
      h.setTimeOfDay(0.45);
      h.focus(0, 0, 10, 95);
    },
  },
  night: {
    desc: 'Night shot — neon signage, ride lighting, nebula sky.',
    setup: (h) => {
      h.setTimeOfDay(0.02);
      h.focus(0, 0, 0, 110);
    },
  },
  street: {
    desc: 'Low guest-level view down a midway path.',
    setup: (h) => {
      h.setTimeOfDay(0.78);
      h.focus(-6, 2, 24, 34);
    },
  },
  ride: {
    desc: 'Close-up on the headline attraction.',
    setup: (h) => {
      h.setTimeOfDay(0.35);
      const ents = [...h.state.entities.values()].filter((e) => e.category === 'ride');
      const target = ents.sort((a, b) => b.stats.totalRiders - a.stats.totalRiders)[0] ?? ents[0];
      if (target) h.focus(target.world.x, target.world.y + 6, target.world.z, 46);
      else h.focus(0, 4, 0, 46);
    },
  },
  crowd: {
    desc: 'Tight shot of guests to judge character quality and animation.',
    setup: (h) => {
      h.setTimeOfDay(0.6);
      const gs = [...h.state.guests.values()];
      const g = gs[Math.floor(gs.length / 2)];
      if (g) h.focus(g.pos.x, g.pos.y + 1.4, g.pos.z, 16);
      else h.focus(0, 2, 20, 16);
    },
  },
  skyline: {
    desc: 'Horizon-heavy composition to judge sky, planet and atmosphere.',
    setup: (h) => {
      h.setTimeOfDay(0.86);
      h.focus(0, 14, -40, 130);
    },
  },
  ui: {
    desc: 'Default gameplay framing with all HUD chrome visible.',
    setup: (h) => {
      h.setTimeOfDay(0.5);
      h.focus(0, 0, 0, 105);
    },
  },
};

const requested = (arg('shots', 'hero,midday,night,street,ride,crowd,skyline,ui'))
  .split(',')
  .map((s) => s.trim())
  .filter((s) => SHOTS[s]);

function startServer() {
  return new Promise((resolvePromise, reject) => {
    const proc = spawn(
      process.execPath,
      [join(process.cwd(), 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(PORT), '--strictPort'],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    const onData = (buf) => {
      out += buf.toString();
      if (/Local:\s+http/.test(out)) resolvePromise({ proc, url: `http://localhost:${PORT}/` });
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('exit', (code) => reject(new Error(`vite exited early (${code})\n${out}`)));
    setTimeout(() => reject(new Error(`vite did not start in 60s\n${out}`)), 60_000);
  });
}

async function main() {
  mkdirSync(OUT, { recursive: true });

  const { proc, url } = await startServer();
  const browser = await chromium.launch({
    // The container ships a pinned Chromium; use it rather than letting
    // Playwright hunt for a build matching its own version.
    executablePath: existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    args: [
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-sandbox',
      '--disable-dev-shm-usage',
    ],
  });

  const page = await browser.newPage({
    viewport: { width: WIDTH, height: HEIGHT },
    deviceScaleFactor: 1,
  });

  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

  const report = { url, shots: [], errors: consoleErrors, fps: 0, stats: null };

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForFunction(() => !!window.__COSMIC, null, { timeout: 60_000 });
    await page.waitForFunction(() => window.__COSMIC.ready, null, { timeout: 120_000 });

    // Fill the park before photographing it. Rendering is software-rasterised
    // here (~0.4 fps at this resolution), and the render loop clamps dt to
    // 0.1s, so waiting on wall-clock would advance the simulation by seconds
    // per minute. warmSim runs the sim systems directly instead.
    const warmed = await page.evaluate(
      (secs) => window.__COSMIC.warmSim(secs),
      WARM,
    );
    process.stdout.write(`warmed ${WARM}s of sim -> ${warmed} guests\n`);
    await page.waitForTimeout(SETTLE);

    for (const name of requested) {
      await page.evaluate((n) => {
        const shots = {
          hero: (h) => { h.setTimeOfDay(0.72); h.focus(0, 0, 0, 165); },
          midday: (h) => { h.setTimeOfDay(0.45); h.focus(0, 0, 10, 95); },
          night: (h) => { h.setTimeOfDay(0.02); h.focus(0, 0, 0, 110); },
          street: (h) => { h.setTimeOfDay(0.78); h.focus(-6, 2, 24, 34); },
          ride: (h) => {
            h.setTimeOfDay(0.35);
            const ents = [...h.state.entities.values()].filter((e) => e.category === 'ride');
            const t = ents.sort((a, b) => b.stats.totalRiders - a.stats.totalRiders)[0] ?? ents[0];
            if (t) h.focus(t.world.x, t.world.y + 6, t.world.z, 46); else h.focus(0, 4, 0, 46);
          },
          crowd: (h) => {
            h.setTimeOfDay(0.6);
            const gs = [...h.state.guests.values()];
            const g = gs[Math.floor(gs.length / 2)];
            if (g) h.focus(g.pos.x, g.pos.y + 1.4, g.pos.z, 16); else h.focus(0, 2, 20, 16);
          },
          skyline: (h) => { h.setTimeOfDay(0.86); h.focus(0, 14, -40, 130); },
          ui: (h) => { h.setTimeOfDay(0.5); h.focus(0, 0, 0, 105); },
        };
        shots[n]?.(window.__COSMIC);
      }, name);

      // Camera flights are eased, so give them time to arrive and settle.
      await page.waitForTimeout(1500);

      const file = join(OUT, TAG ? `${TAG}-${name}.png` : `${name}.png`);
      await page.screenshot({ path: file, timeout: SHOT_TIMEOUT });
      report.shots.push({ name, file, desc: SHOTS[name].desc });
      process.stdout.write(`captured ${file}\n`);
    }

    report.fps = await page.evaluate(() => window.__COSMIC.fps);
    report.stats = await page.evaluate(() => {
      const s = window.__COSMIC.state;
      const info = window.__COSMIC.app.context.renderer.info;
      return {
        guests: s.guests.size,
        entities: s.entities.size,
        staff: s.staff.size,
        cash: Math.round(s.economy.cash),
        rating: Math.round(s.park.rating),
        drawCalls: info.render.calls,
        triangles: info.render.triangles,
        programs: info.programs?.length ?? 0,
        textures: info.memory.textures,
        geometries: info.memory.geometries,
      };
    });
  } finally {
    await browser.close().catch(() => {});
    proc.kill('SIGTERM');
  }

  const reportPath = join(OUT, TAG ? `${TAG}-report.json` : 'report.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ fps: report.fps, stats: report.stats, errors: report.errors.slice(0, 20) }, null, 2));

  if (report.errors.length) process.exitCode = 0; // report, don't fail the capture
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
