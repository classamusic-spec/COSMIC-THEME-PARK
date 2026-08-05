/**
 * Cosmic Theme Park — UI design system.
 *
 * Every pixel of chrome in the game is styled from this one injected sheet.
 * There is no external stylesheet and no web font: the art bible forbids
 * network assets, and a HUD that flashes unstyled on a slow first paint would
 * be the first thing a player sees.
 *
 * The look, in one line: **warm sci-fi glass** — near-black `#0b0d1a` panels
 * at ~86 % opacity with a heavy backdrop blur, hairline violet borders, and
 * exactly two accent hues (cyan `#4fd6ff` for "system", orange `#ff7a29` for
 * "money and warmth"). Numbers are always monospace and tabular so a cash
 * readout never jitters as it ticks. Nothing interactive is smaller than
 * 44 px, because a seven-year-old is holding the mouse.
 */

/** Accent palette, shared with the canvas-drawn finance chart. */
export const UI_COLORS = {
  cyan: '#4fd6ff',
  orange: '#ff7a29',
  mint: '#4ff0c1',
  custard: '#ffd166',
  rose: '#ff3b57',
  magenta: '#ff4fd8',
  text: '#e9edff',
  dim: '#96a0c6',
  faint: '#6a739a',
  panel: '#0b0d1a',
} as const;

const STYLE_ID = 'cosmic-ui-style';

const CSS = `
#ui-root {
  --bg:        rgba(11, 13, 26, 0.86);
  --bg-solid:  #0b0d1a;
  --raise:     rgba(255, 255, 255, 0.045);
  --raise-2:   rgba(255, 255, 255, 0.085);
  --line:      rgba(150, 170, 235, 0.14);
  --line-hi:   rgba(120, 220, 255, 0.34);
  --txt:       ${UI_COLORS.text};
  --dim:       ${UI_COLORS.dim};
  --faint:     ${UI_COLORS.faint};
  --cyan:      ${UI_COLORS.cyan};
  --orange:    ${UI_COLORS.orange};
  --mint:      ${UI_COLORS.mint};
  --custard:   ${UI_COLORS.custard};
  --rose:      ${UI_COLORS.rose};
  --magenta:   ${UI_COLORS.magenta};
  --r-lg: 20px;
  --r-md: 14px;
  --r-sm: 10px;
  --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
  --sans: 'Rajdhani', 'Eurostile', 'Segoe UI', system-ui, -apple-system, sans-serif;
  --shadow: 0 20px 48px rgba(0, 0, 0, 0.55), 0 2px 12px rgba(0, 0, 0, 0.4);
  --inset: inset 0 1px 0 rgba(255, 255, 255, 0.07);
  --sat: env(safe-area-inset-top, 0px);
  --sab: env(safe-area-inset-bottom, 0px);
  --sal: env(safe-area-inset-left, 0px);
  --sar: env(safe-area-inset-right, 0px);
  --pad: 12px;
  --topbar-h: 64px;
  --insp-w: 348px;
  font-family: var(--sans);
  color: var(--txt);
  font-size: 14px;
  line-height: 1.35;
  -webkit-font-smoothing: antialiased;
}

#ui-root *, #ui-root *::before, #ui-root *::after { box-sizing: border-box; }
#ui-root button { font: inherit; color: inherit; border: 0; background: none; margin: 0; padding: 0; cursor: pointer; }
#ui-root button:focus-visible,
#ui-root [role="button"]:focus-visible { outline: 2px solid var(--cyan); outline-offset: 2px; }
#ui-root [role="button"] { cursor: pointer; -webkit-user-select: none; user-select: none; }
#ui-root .row[role="button"] { transition: background .15s, box-shadow .15s; }
#ui-root .row[role="button"]:hover { background: rgba(79,214,255,.13); }
#ui-root input { font: inherit; color: inherit; }

/* --- scrollbars -------------------------------------------------------- */
#ui-root .cx-scroll { overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: rgba(120,220,255,.28) transparent; }
#ui-root .cx-scroll::-webkit-scrollbar { width: 8px; height: 8px; }
#ui-root .cx-scroll::-webkit-scrollbar-track { background: transparent; }
#ui-root .cx-scroll::-webkit-scrollbar-thumb { background: rgba(120,220,255,.24); border-radius: 99px; border: 2px solid transparent; background-clip: content-box; }
#ui-root .cx-scroll::-webkit-scrollbar-thumb:hover { background: rgba(120,220,255,.42); background-clip: content-box; }

/* --- glass surface ----------------------------------------------------- */
#ui-root .glass {
  position: relative;
  background: var(--bg);
  -webkit-backdrop-filter: blur(22px) saturate(1.45);
  backdrop-filter: blur(22px) saturate(1.45);
  border: 1px solid var(--line);
  border-radius: var(--r-lg);
  box-shadow: var(--shadow), var(--inset);
}
#ui-root .glass::after {
  content: '';
  position: absolute; inset: 0;
  border-radius: inherit;
  pointer-events: none;
  background: linear-gradient(180deg, rgba(120, 200, 255, 0.055), rgba(120, 200, 255, 0) 42%);
}

/* --- generic text ------------------------------------------------------ */
#ui-root .lab { font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase; color: var(--dim); font-weight: 600; }
#ui-root .num { font-family: var(--mono); font-variant-numeric: tabular-nums; letter-spacing: -0.02em; }
#ui-root .muted { color: var(--dim); }
#ui-root .tiny { font-size: 11px; }

/* =======================================================================
   TOP BAR
   ======================================================================= */
#ui-root .cx-top {
  position: fixed;
  top: calc(var(--pad) + var(--sat));
  left: calc(var(--pad) + var(--sal));
  right: calc(var(--pad) + var(--sar));
  height: var(--topbar-h);
  display: flex; align-items: center; gap: 8px;
  padding: 7px 9px;
  z-index: 40;
  animation: cx-drop .42s cubic-bezier(.2,.9,.3,1.15);
}
@keyframes cx-drop { from { opacity: 0; transform: translateY(-18px); } to { opacity: 1; transform: none; } }

#ui-root .cx-crest {
  width: 48px; height: 48px; flex: 0 0 auto;
  border-radius: 15px;
  display: grid; place-items: center;
  font-size: 24px;
  background: radial-gradient(120% 120% at 30% 20%, rgba(79,214,255,.36), rgba(255,122,41,.20) 62%, rgba(255,122,41,0) 100%);
  border: 1px solid rgba(120,220,255,.34);
  box-shadow: 0 0 22px rgba(79,214,255,.24), var(--inset);
}
#ui-root .cx-title { display: flex; flex-direction: column; gap: 1px; margin: 0 6px 0 2px; min-width: 0; }
#ui-root .cx-title b { font-size: 15px; font-weight: 700; letter-spacing: .09em; text-transform: uppercase; white-space: nowrap; }
#ui-root .cx-title span { font-size: 9.5px; letter-spacing: .18em; text-transform: uppercase; color: var(--faint); white-space: nowrap; }

#ui-root .cx-sep { width: 1px; height: 30px; background: var(--line); flex: 0 0 auto; margin: 0 3px; }
#ui-root .cx-spring { flex: 1 1 auto; min-width: 4px; }

#ui-root .stat {
  display: flex; align-items: center; gap: 10px;
  min-height: 48px; padding: 5px 14px 5px 12px;
  border-radius: var(--r-md);
  background: var(--raise);
  border: 1px solid rgba(255,255,255,.055);
  flex: 0 0 auto;
}
#ui-root .stat > .ico { font-size: 18px; line-height: 1; filter: drop-shadow(0 0 8px rgba(79,214,255,.5)); }
#ui-root .stat .col { display: flex; flex-direction: column; gap: 0; }
#ui-root .stat .val { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 19px; font-weight: 600; letter-spacing: -0.025em; line-height: 1.15; }
#ui-root .stat .sub { font-size: 9.5px; letter-spacing: .14em; text-transform: uppercase; color: var(--faint); font-weight: 600; }
#ui-root .stat.money .val { color: var(--custard); text-shadow: 0 0 16px rgba(255,209,102,.32); }
#ui-root .stat.money.neg .val { color: var(--rose); text-shadow: 0 0 16px rgba(255,59,87,.34); }

#ui-root .gauge { position: relative; width: 42px; height: 42px; flex: 0 0 auto; }
#ui-root .gauge svg { display: block; width: 42px; height: 42px; transform: rotate(-90deg); }
#ui-root .gauge .trk { fill: none; stroke: rgba(255,255,255,.10); stroke-width: 4.5; stroke-linecap: round; }
#ui-root .gauge .arc { fill: none; stroke: var(--cyan); stroke-width: 4.5; stroke-linecap: round; transition: stroke-dashoffset .5s cubic-bezier(.3,.9,.3,1), stroke .5s; filter: drop-shadow(0 0 5px currentColor); }
#ui-root .gauge .pip { position: absolute; inset: 0; display: grid; place-items: center; font-family: var(--mono); font-size: 11px; font-weight: 700; letter-spacing: -.03em; }

/* speed control */
#ui-root .cx-speed { display: flex; gap: 3px; padding: 4px; border-radius: var(--r-md); background: rgba(0,0,0,.34); border: 1px solid rgba(255,255,255,.06); flex: 0 0 auto; }
#ui-root .cx-speed button {
  width: 44px; height: 40px; border-radius: 10px;
  display: grid; place-items: center;
  font-family: var(--mono); font-size: 12.5px; font-weight: 700; color: var(--dim);
  transition: background .16s, color .16s, transform .12s;
}
#ui-root .cx-speed button:hover { background: rgba(255,255,255,.07); color: var(--txt); }
#ui-root .cx-speed button.on {
  background: linear-gradient(180deg, rgba(79,214,255,.30), rgba(79,214,255,.13));
  color: #eafaff; box-shadow: 0 0 0 1px rgba(79,214,255,.5), 0 6px 18px rgba(79,214,255,.24);
}
#ui-root .cx-speed button.on.paused { background: linear-gradient(180deg, rgba(255,122,41,.34), rgba(255,122,41,.14)); box-shadow: 0 0 0 1px rgba(255,122,41,.55), 0 6px 18px rgba(255,122,41,.25); color: #fff1e4; }

/* icon buttons */
#ui-root .iconbtn {
  position: relative;
  width: 46px; height: 46px; flex: 0 0 auto;
  border-radius: var(--r-md);
  display: grid; place-items: center;
  font-size: 19px;
  background: var(--raise);
  border: 1px solid rgba(255,255,255,.055);
  transition: background .16s, border-color .16s, transform .14s cubic-bezier(.2,.9,.3,1.3), box-shadow .16s;
}
#ui-root .iconbtn:hover { background: rgba(79,214,255,.14); border-color: var(--line-hi); transform: translateY(-2px); }
#ui-root .iconbtn:active { transform: translateY(0) scale(.95); }
#ui-root .iconbtn.on { background: linear-gradient(180deg, rgba(79,214,255,.26), rgba(79,214,255,.10)); border-color: rgba(79,214,255,.6); box-shadow: 0 6px 20px rgba(79,214,255,.22); }
#ui-root .iconbtn .dot {
  position: absolute; top: 5px; right: 5px;
  min-width: 8px; height: 8px; border-radius: 99px;
  background: var(--orange); box-shadow: 0 0 8px var(--orange);
}

/* =======================================================================
   PILL / BUTTON PRIMITIVES
   ======================================================================= */
#ui-root .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  min-height: 44px; padding: 0 18px;
  border-radius: var(--r-md);
  background: var(--raise-2);
  border: 1px solid rgba(255,255,255,.08);
  font-size: 13.5px; font-weight: 600; letter-spacing: .02em;
  transition: background .16s, border-color .16s, transform .12s, box-shadow .16s;
  white-space: nowrap;
}
#ui-root .btn:hover { background: rgba(79,214,255,.16); border-color: var(--line-hi); }
#ui-root .btn:active { transform: scale(.97); }
#ui-root .btn.sm { min-height: 34px; padding: 0 12px; font-size: 12px; border-radius: var(--r-sm); }
#ui-root .btn.primary { background: linear-gradient(180deg, rgba(255,122,41,.92), rgba(226,92,22,.92)); border-color: rgba(255,168,104,.6); color: #1a0d04; box-shadow: 0 8px 24px rgba(255,122,41,.3); }
#ui-root .btn.primary:hover { background: linear-gradient(180deg, #ff8f47, #f0700f); }
#ui-root .btn.cyan { background: linear-gradient(180deg, rgba(79,214,255,.9), rgba(30,168,222,.9)); border-color: rgba(150,235,255,.6); color: #04202b; box-shadow: 0 8px 24px rgba(79,214,255,.28); }
#ui-root .btn.danger { background: rgba(255,59,87,.18); border-color: rgba(255,59,87,.42); color: #ffc4cd; }
#ui-root .btn.danger:hover { background: rgba(255,59,87,.32); }
#ui-root .btn[disabled] { opacity: .38; pointer-events: none; }

/* =======================================================================
   BUILD BAR
   ======================================================================= */
#ui-root .cx-build {
  position: fixed;
  bottom: calc(var(--pad) + var(--sab));
  left: calc(var(--pad) + var(--sal));
  right: calc(var(--insp-w) + 24px + var(--sar));
  display: flex; flex-direction: column; align-items: center; gap: 9px;
  pointer-events: none;
  z-index: 38;
}
#ui-root .cx-build > * { pointer-events: auto; }

#ui-root .cx-hint {
  display: flex; align-items: center; gap: 8px;
  max-width: 100%;
  padding: 7px 15px 7px 12px;
  border-radius: 99px;
  font-size: 12.5px; font-weight: 600;
  background: rgba(11,13,26,.88);
  -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px);
  border: 1px solid var(--line);
  box-shadow: 0 10px 28px rgba(0,0,0,.45);
  animation: cx-pop .22s cubic-bezier(.2,.9,.3,1.35);
}
#ui-root .cx-hint .k { font-family: var(--mono); font-size: 10.5px; padding: 2px 6px; border-radius: 6px; background: rgba(255,255,255,.10); border: 1px solid rgba(255,255,255,.10); color: var(--dim); }
#ui-root .cx-hint.ok { border-color: rgba(79,240,193,.4); }
#ui-root .cx-hint.bad { border-color: rgba(255,59,87,.45); color: #ffc8d0; }
@keyframes cx-pop { from { opacity: 0; transform: translateY(10px) scale(.96); } to { opacity: 1; transform: none; } }

#ui-root .cx-drawer {
  width: 100%;
  max-height: min(46vh, 330px);
  padding: 12px 14px 14px;
  display: flex; flex-direction: column; gap: 10px;
  transform-origin: bottom center;
  animation: cx-rise .26s cubic-bezier(.2,.9,.3,1.2);
}
@keyframes cx-rise { from { opacity: 0; transform: translateY(22px) scale(.985); } to { opacity: 1; transform: none; } }
#ui-root .cx-drawer .head { display: flex; align-items: baseline; gap: 10px; }
#ui-root .cx-drawer .head h3 { margin: 0; font-size: 13px; letter-spacing: .16em; text-transform: uppercase; font-weight: 700; }
#ui-root .cx-drawer .head p { margin: 0; font-size: 11.5px; color: var(--dim); flex: 1 1 auto; }

#ui-root .cx-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(138px, 1fr));
  gap: 9px;
  padding-right: 4px;
  align-content: start;
}

#ui-root .cx-tabs {
  display: flex; gap: 4px; padding: 5px;
  border-radius: 18px;
  max-width: 100%;
  overflow-x: auto; scrollbar-width: none;
}
#ui-root .cx-tabs::-webkit-scrollbar { display: none; }
#ui-root .cx-tabs button {
  display: flex; align-items: center; gap: 8px;
  height: 46px; padding: 0 16px;
  border-radius: 13px;
  font-size: 13px; font-weight: 600; letter-spacing: .04em;
  color: var(--dim);
  white-space: nowrap;
  transition: background .16s, color .16s, box-shadow .16s, transform .14s cubic-bezier(.2,.9,.3,1.3);
}
#ui-root .cx-tabs button .g { font-size: 17px; line-height: 1; }
#ui-root .cx-tabs button:hover { background: rgba(255,255,255,.07); color: var(--txt); transform: translateY(-1px); }
#ui-root .cx-tabs button.on {
  color: #04202b;
  background: linear-gradient(180deg, #6fe0ff, #34b6e6);
  box-shadow: 0 8px 22px rgba(79,214,255,.3);
}
#ui-root .cx-tabs button.on .g { filter: drop-shadow(0 1px 1px rgba(0,0,0,.25)); }
#ui-root .cx-tabs .tsep { width: 1px; align-self: center; height: 26px; background: var(--line); margin: 0 3px; }

/* build card */
#ui-root .card {
  position: relative;
  display: flex; flex-direction: column; gap: 6px;
  padding: 10px 10px 9px;
  border-radius: var(--r-md);
  background: var(--raise);
  border: 1px solid rgba(255,255,255,.07);
  text-align: left;
  transition: background .16s, border-color .16s, transform .16s cubic-bezier(.2,.9,.3,1.3), box-shadow .16s;
}
/* Cards are sized by their content. Do not put a floor on the row or on the
   card (grid-auto-rows minmax, or min-height): Chromium then sizes the row to
   that floor and the price line spills out below the card border. */
#ui-root .card > * { flex: 0 0 auto; }
#ui-root .card:hover { transform: translateY(-3px); background: rgba(79,214,255,.11); border-color: var(--line-hi); }
#ui-root .card.on {
  background: linear-gradient(180deg, rgba(79,214,255,.22), rgba(79,214,255,.07));
  border-color: rgba(79,214,255,.75);
  box-shadow: 0 0 0 1px rgba(79,214,255,.35), 0 12px 28px rgba(79,214,255,.2);
}
#ui-root .card.locked { background: rgba(255,255,255,.022); border-style: dashed; border-color: rgba(255,79,216,.24); }
#ui-root .card.locked .glyph { opacity: .45; filter: grayscale(.8) drop-shadow(0 2px 5px rgba(0,0,0,.6)); }
#ui-root .card.locked .nm { color: var(--dim); font-weight: 600; }
#ui-root .card.locked .track > i { opacity: .35; }
#ui-root .card.locked:hover { transform: none; background: rgba(255,79,216,.07); border-color: rgba(255,79,216,.45); }
#ui-root .card.poor { opacity: .62; }
#ui-root .card .top { display: flex; align-items: flex-start; gap: 8px; }
#ui-root .card .glyph { font-size: 25px; line-height: 1; flex: 0 0 auto; filter: drop-shadow(0 2px 5px rgba(0,0,0,.6)); }
#ui-root .card .nm { font-size: 12.5px; font-weight: 700; line-height: 1.16; letter-spacing: .01em; }
#ui-root .card .cost { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 12px; font-weight: 600; color: var(--custard); }
#ui-root .card.poor .cost { color: var(--rose); }
#ui-root .card .tag { font-size: 9.5px; letter-spacing: .12em; text-transform: uppercase; color: var(--faint); font-weight: 700; }
#ui-root .card .lock { display: flex; align-items: center; gap: 4px; font-size: 9.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--magenta); font-weight: 700; }

/* stat bars */
#ui-root .bars { display: flex; flex-direction: column; gap: 3px; margin-top: auto; }
#ui-root .barrow { display: flex; align-items: center; gap: 6px; }
#ui-root .barrow .bk { font-size: 9px; font-weight: 800; width: 8px; color: var(--faint); letter-spacing: 0; }
#ui-root .track { flex: 1 1 auto; height: 4px; border-radius: 99px; background: rgba(255,255,255,.10); overflow: hidden; }
#ui-root .track > i { display: block; height: 100%; border-radius: 99px; }

/* =======================================================================
   SIDE PANEL (finance / staff / research / objectives / settings)
   ======================================================================= */
#ui-root .cx-panel {
  position: fixed;
  top: calc(var(--pad) * 2 + var(--topbar-h) + var(--sat));
  left: calc(var(--pad) + var(--sal));
  width: 418px;
  max-width: calc(100vw - 24px);
  max-height: calc(100vh - var(--topbar-h) - 128px - var(--sat) - var(--sab));
  display: flex; flex-direction: column;
  z-index: 39;
  animation: cx-slide-l .28s cubic-bezier(.2,.9,.3,1.2);
}
@keyframes cx-slide-l { from { opacity: 0; transform: translateX(-26px) scale(.985); } to { opacity: 1; transform: none; } }

#ui-root .cx-panel > header {
  display: flex; align-items: center; gap: 10px;
  padding: 13px 12px 11px 16px;
  border-bottom: 1px solid var(--line);
  flex: 0 0 auto;
}
#ui-root .cx-panel > header .g { font-size: 19px; line-height: 1; }
#ui-root .cx-panel > header h2 { margin: 0; font-size: 14px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; flex: 1 1 auto; }
#ui-root .cx-panel > header .x { width: 34px; height: 34px; border-radius: 10px; display: grid; place-items: center; font-size: 15px; color: var(--dim); background: var(--raise); transition: background .16s, color .16s; }
#ui-root .cx-panel > header .x:hover { background: rgba(255,59,87,.25); color: #ffd4da; }
#ui-root .cx-panel > .body { padding: 14px 16px 16px; display: flex; flex-direction: column; gap: 14px; flex: 1 1 auto; min-height: 0; }

#ui-root .sect { display: flex; flex-direction: column; gap: 8px; }
#ui-root .sect > .lab { display: flex; align-items: center; gap: 8px; }
#ui-root .sect > .lab::after { content: ''; flex: 1 1 auto; height: 1px; background: var(--line); }

#ui-root .rows { display: flex; flex-direction: column; gap: 1px; border-radius: var(--r-sm); overflow: hidden; }
#ui-root .row { display: flex; align-items: center; gap: 10px; padding: 8px 11px; background: rgba(255,255,255,.035); font-size: 13px; }
#ui-root .row .n { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#ui-root .row .v { font-family: var(--mono); font-variant-numeric: tabular-nums; font-weight: 600; letter-spacing: -.02em; }
#ui-root .row.pos .v { color: var(--mint); }
#ui-root .row.neg .v { color: var(--rose); }
#ui-root .row.total { background: rgba(120,200,255,.10); font-weight: 700; }
#ui-root .row.total .v { font-size: 15px; }

#ui-root canvas.chart { display: block; width: 100%; height: 132px; border-radius: var(--r-md); background: rgba(0,0,0,.28); border: 1px solid var(--line); }

/* slider */
#ui-root .slider { display: flex; flex-direction: column; gap: 6px; }
#ui-root .slider .hd { display: flex; align-items: baseline; gap: 8px; }
#ui-root .slider .hd .v { margin-left: auto; font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 15px; font-weight: 700; color: var(--custard); }
#ui-root input[type=range] { -webkit-appearance: none; appearance: none; width: 100%; height: 28px; background: transparent; cursor: pointer; }
#ui-root input[type=range]::-webkit-slider-runnable-track { height: 6px; border-radius: 99px; background: linear-gradient(90deg, var(--cyan) var(--fill, 50%), rgba(255,255,255,.12) var(--fill, 50%)); }
#ui-root input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 22px; height: 22px; margin-top: -8px; border-radius: 99px; background: #fff; border: 3px solid var(--cyan); box-shadow: 0 2px 10px rgba(0,0,0,.55), 0 0 14px rgba(79,214,255,.5); }
#ui-root input[type=range]::-moz-range-track { height: 6px; border-radius: 99px; background: rgba(255,255,255,.12); }
#ui-root input[type=range]::-moz-range-progress { height: 6px; border-radius: 99px; background: var(--cyan); }
#ui-root input[type=range]::-moz-range-thumb { width: 18px; height: 18px; border-radius: 99px; background: #fff; border: 3px solid var(--cyan); }

/* =======================================================================
   INSPECTOR
   ======================================================================= */
#ui-root .cx-insp {
  position: fixed;
  top: calc(var(--pad) * 2 + var(--topbar-h) + var(--sat));
  right: calc(var(--pad) + var(--sar));
  width: var(--insp-w);
  max-height: calc(100vh - var(--topbar-h) - 168px - var(--sat) - var(--sab));
  display: flex; flex-direction: column;
  z-index: 39;
  animation: cx-slide-r .28s cubic-bezier(.2,.9,.3,1.2);
}
@keyframes cx-slide-r { from { opacity: 0; transform: translateX(26px) scale(.985); } to { opacity: 1; transform: none; } }
#ui-root .cx-insp > header { display: flex; align-items: center; gap: 10px; padding: 12px 10px 11px 14px; border-bottom: 1px solid var(--line); flex: 0 0 auto; }
#ui-root .cx-insp > header .g { width: 38px; height: 38px; border-radius: 11px; display: grid; place-items: center; font-size: 20px; background: var(--raise-2); border: 1px solid rgba(255,255,255,.08); flex: 0 0 auto; }
#ui-root .cx-insp > header .t { flex: 1 1 auto; min-width: 0; }
#ui-root .cx-insp > header .t b { display: block; font-size: 15px; font-weight: 700; line-height: 1.15; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#ui-root .cx-insp > header .x { width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center; color: var(--dim); background: var(--raise); flex: 0 0 auto; }
#ui-root .cx-insp > header .x:hover { background: rgba(255,59,87,.25); color: #ffd4da; }
#ui-root .cx-insp > .body { padding: 12px 14px 14px; display: flex; flex-direction: column; gap: 12px; }

#ui-root .pill { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 99px; font-size: 10.5px; font-weight: 700; letter-spacing: .1em; text-transform: uppercase; border: 1px solid currentColor; }
#ui-root .pill.good { color: var(--mint); background: rgba(79,240,193,.13); }
#ui-root .pill.warn { color: var(--custard); background: rgba(255,209,102,.13); }
#ui-root .pill.bad  { color: var(--rose); background: rgba(255,59,87,.14); }
#ui-root .pill.info { color: var(--cyan); background: rgba(79,214,255,.13); }

#ui-root .kpis { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
#ui-root .kpi { padding: 8px 10px; border-radius: var(--r-sm); background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.05); }
#ui-root .kpi .v { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 16px; font-weight: 700; letter-spacing: -.03em; line-height: 1.2; }
#ui-root .kpi .k { font-size: 9.5px; letter-spacing: .12em; text-transform: uppercase; color: var(--faint); font-weight: 700; margin-top: 1px; }

#ui-root .need { display: flex; flex-direction: column; gap: 3px; }
#ui-root .need .hd { display: flex; align-items: center; gap: 6px; font-size: 11.5px; }
#ui-root .need .hd .n { flex: 1 1 auto; color: var(--dim); }
#ui-root .need .hd .v { font-family: var(--mono); font-size: 11px; color: var(--faint); }
#ui-root .need .track { height: 7px; }

#ui-root .bubble {
  position: relative;
  padding: 10px 12px; border-radius: 12px 12px 12px 4px;
  background: rgba(255,255,255,.07);
  border: 1px solid rgba(255,255,255,.09);
  font-size: 13px; font-style: italic; line-height: 1.4;
}

/* =======================================================================
   TOASTS
   ======================================================================= */
#ui-root .cx-toasts {
  position: fixed;
  right: calc(var(--pad) + var(--sar));
  bottom: calc(var(--pad) + var(--sab));
  width: var(--insp-w);
  display: flex; flex-direction: column; gap: 8px;
  align-items: stretch;
  pointer-events: none;
  z-index: 41;
}
#ui-root .toast {
  pointer-events: auto;
  display: flex; align-items: flex-start; gap: 10px;
  padding: 11px 13px;
  border-radius: var(--r-md);
  background: rgba(11,13,26,.9);
  -webkit-backdrop-filter: blur(18px) saturate(1.4); backdrop-filter: blur(18px) saturate(1.4);
  border: 1px solid var(--line);
  border-left: 3px solid var(--cyan);
  box-shadow: 0 14px 34px rgba(0,0,0,.5);
  font-size: 12.5px; line-height: 1.38;
  text-align: left;
  animation: cx-toast-in .3s cubic-bezier(.2,.9,.3,1.3);
  transition: opacity .3s, transform .3s;
  will-change: transform;
}
#ui-root .toast .g { font-size: 16px; line-height: 1.2; flex: 0 0 auto; }
#ui-root .toast .m { flex: 1 1 auto; min-width: 0; }
#ui-root .toast.good { border-left-color: var(--mint); }
#ui-root .toast.warn { border-left-color: var(--custard); }
#ui-root .toast.bad  { border-left-color: var(--rose); }
#ui-root .toast.clickable { cursor: pointer; }
#ui-root .toast.clickable:hover { background: rgba(24,28,54,.94); }
#ui-root .toast.out { opacity: 0; transform: translateX(24px); }
@keyframes cx-toast-in { from { transform: translateX(26px) scale(.97); } to { transform: none; } }

/* =======================================================================
   OBJECTIVE TRACKER + TUTORIAL
   ======================================================================= */
#ui-root .cx-track-card {
  position: fixed;
  left: calc(var(--pad) + var(--sal));
  bottom: calc(var(--pad) + var(--sab) + 68px);
  width: 300px;
  padding: 11px 13px 12px;
  display: flex; flex-direction: column; gap: 8px;
  z-index: 37;
  animation: cx-pop .32s cubic-bezier(.2,.9,.3,1.25);
}
#ui-root .cx-track-card .hd { display: flex; align-items: center; gap: 8px; }
#ui-root .cx-track-card .hd .g { font-size: 15px; }
#ui-root .cx-track-card .hd b { font-size: 10.5px; letter-spacing: .16em; text-transform: uppercase; flex: 1 1 auto; color: var(--cyan); }
#ui-root .cx-track-card .hd .x { width: 24px; height: 24px; border-radius: 7px; display: grid; place-items: center; color: var(--faint); font-size: 12px; }
#ui-root .cx-track-card .hd .x:hover { background: rgba(255,255,255,.09); color: var(--txt); }
#ui-root .cx-track-card .txt { font-size: 13px; line-height: 1.38; }
#ui-root .cx-track-card.tut { border-color: rgba(255,122,41,.4); box-shadow: var(--shadow), 0 0 34px rgba(255,122,41,.15), var(--inset); }
#ui-root .cx-track-card.tut .hd b { color: var(--orange); }

#ui-root .obj { display: flex; flex-direction: column; gap: 5px; padding: 9px 11px; border-radius: var(--r-sm); background: rgba(255,255,255,.035); }
#ui-root .obj .t { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; line-height: 1.35; }
#ui-root .obj .t .c { flex: 0 0 auto; width: 16px; height: 16px; border-radius: 5px; border: 1.5px solid var(--faint); display: grid; place-items: center; font-size: 10px; margin-top: 1px; }
#ui-root .obj.done { opacity: .6; }
#ui-root .obj.done .t .c { border-color: var(--mint); color: var(--mint); background: rgba(79,240,193,.16); }
#ui-root .obj.done .t span { text-decoration: line-through; text-decoration-color: rgba(255,255,255,.3); }
#ui-root .obj .pc { font-family: var(--mono); font-size: 10.5px; color: var(--faint); margin-left: auto; }

@keyframes cx-celebrate { 0% { box-shadow: 0 0 0 0 rgba(79,240,193,.55); } 70% { box-shadow: 0 0 0 16px rgba(79,240,193,0); } 100% { box-shadow: 0 0 0 0 rgba(79,240,193,0); } }
#ui-root .celebrate { animation: cx-celebrate 1.1s ease-out 2; }

/* =======================================================================
   MAIN MENU / WORLD SELECT
   ======================================================================= */
#ui-root .cx-menu {
  position: fixed; inset: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 26px;
  padding: 34px calc(24px + var(--sal)) calc(30px + var(--sab)) calc(24px + var(--sar));
  background:
    radial-gradient(120% 90% at 50% 0%, rgba(79,214,255,.12), rgba(5,6,15,0) 60%),
    radial-gradient(90% 70% at 50% 110%, rgba(255,122,41,.14), rgba(5,6,15,0) 60%),
    rgba(5,6,15,.82);
  -webkit-backdrop-filter: blur(14px) saturate(1.2); backdrop-filter: blur(14px) saturate(1.2);
  z-index: 60;
  overflow-y: auto;
  animation: cx-fade .5s ease;
}
@keyframes cx-fade { from { opacity: 0; } to { opacity: 1; } }
#ui-root .cx-menu.out { animation: cx-fade-out .32s ease forwards; }
@keyframes cx-fade-out { from { opacity: 1; } to { opacity: 0; transform: scale(1.02); } }

#ui-root .cx-menu .wordmark { text-align: center; display: flex; flex-direction: column; gap: 6px; }
#ui-root .cx-menu .wordmark h1 {
  margin: 0; font-size: clamp(34px, 5.2vw, 62px); font-weight: 800; letter-spacing: .2em; text-transform: uppercase;
  background: linear-gradient(180deg, #ffffff 6%, #9fe6ff 46%, #4fd6ff 74%, #ff9a4f 130%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
  text-shadow: 0 0 60px rgba(79,214,255,.35);
  padding-right: .2em;
}
#ui-root .cx-menu .wordmark p { margin: 0; font-size: 12.5px; letter-spacing: .34em; text-transform: uppercase; color: var(--dim); }

#ui-root .worlds { display: grid; grid-template-columns: repeat(auto-fit, minmax(196px, 1fr)); gap: 12px; width: min(1080px, 100%); }
#ui-root .world {
  position: relative; overflow: hidden;
  display: flex; flex-direction: column; gap: 6px; align-items: flex-start;
  padding: 16px 15px 15px;
  border-radius: 18px;
  min-height: 168px;
  text-align: left;
  border: 1px solid var(--line);
  background: var(--bg);
  transition: transform .2s cubic-bezier(.2,.9,.3,1.3), border-color .2s, box-shadow .2s;
}
#ui-root .world .orb { width: 46px; height: 46px; border-radius: 99px; margin-bottom: 4px; box-shadow: 0 0 26px -2px currentColor, inset -8px -8px 16px rgba(0,0,0,.45); }
#ui-root .world b { font-size: 16px; font-weight: 700; letter-spacing: .05em; }
#ui-root .world p { margin: 0; font-size: 11.5px; color: var(--dim); line-height: 1.4; }
#ui-root .world .st { margin-top: auto; font-size: 10px; letter-spacing: .14em; text-transform: uppercase; font-weight: 700; }
#ui-root .world.open { border-color: rgba(79,214,255,.5); box-shadow: 0 0 0 1px rgba(79,214,255,.25), 0 20px 44px rgba(0,0,0,.5); }
#ui-root .world.open:hover { transform: translateY(-5px); border-color: var(--cyan); box-shadow: 0 0 0 1px rgba(79,214,255,.5), 0 26px 54px rgba(79,214,255,.2); }
#ui-root .world.open .st { color: var(--mint); }
#ui-root .world.lock { opacity: .5; cursor: not-allowed; filter: saturate(.5); }
#ui-root .world.lock .st { color: var(--faint); }

#ui-root .cx-menu .menu-actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; }
#ui-root .cx-menu .foot { font-size: 11px; color: var(--faint); letter-spacing: .05em; text-align: center; }

/* modal sheet used by settings/save from the menu */
#ui-root .cx-modal { position: fixed; inset: 0; display: grid; place-items: center; padding: 20px; background: rgba(4,5,12,.66); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); z-index: 70; animation: cx-fade .22s ease; }
#ui-root .cx-sheet { width: min(520px, 100%); max-height: calc(100vh - 60px); display: flex; flex-direction: column; animation: cx-rise .26s cubic-bezier(.2,.9,.3,1.2); }
#ui-root .cx-sheet > header { display: flex; align-items: center; gap: 10px; padding: 14px 12px 13px 18px; border-bottom: 1px solid var(--line); }
#ui-root .cx-sheet > header h2 { margin: 0; flex: 1 1 auto; font-size: 14px; font-weight: 700; letter-spacing: .16em; text-transform: uppercase; }
#ui-root .cx-sheet > header .x { width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center; color: var(--dim); background: var(--raise); }
#ui-root .cx-sheet > header .x:hover { background: rgba(255,59,87,.25); color: #ffd4da; }
#ui-root .cx-sheet > .body { padding: 16px 18px 18px; display: flex; flex-direction: column; gap: 16px; }

#ui-root .chips { display: flex; flex-wrap: wrap; gap: 7px; }
#ui-root .chip { display: inline-flex; align-items: center; gap: 6px; min-height: 40px; padding: 0 14px; border-radius: 12px; background: var(--raise); border: 1px solid rgba(255,255,255,.07); font-size: 12.5px; font-weight: 600; transition: background .15s, border-color .15s, color .15s; }
#ui-root .chip:hover { background: rgba(79,214,255,.14); border-color: var(--line-hi); }
#ui-root .chip.on { background: linear-gradient(180deg, rgba(79,214,255,.28), rgba(79,214,255,.1)); border-color: rgba(79,214,255,.7); }

#ui-root .slot { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: var(--r-md); background: rgba(255,255,255,.04); border: 1px solid rgba(255,255,255,.06); }
#ui-root .slot .t { flex: 1 1 auto; min-width: 0; }
#ui-root .slot .t b { display: block; font-size: 13px; }
#ui-root .slot .t span { font-size: 10.5px; color: var(--faint); font-family: var(--mono); }

/* =======================================================================
   RESPONSIVE
   ======================================================================= */
@media (max-width: 1360px) {
  #ui-root .cx-build { right: calc(var(--pad) + var(--sar)); }
  #ui-root .cx-toasts { bottom: calc(var(--pad) + var(--sab) + 62px); }
}
@media (max-width: 1080px) {
  #ui-root { --topbar-h: 58px; --insp-w: 306px; }
  #ui-root .cx-title { display: none; }
  #ui-root .stat.wide { display: none; }
}
@media (max-width: 820px) {
  #ui-root { --pad: 8px; }
  #ui-root .cx-top { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; }
  #ui-root .cx-top::-webkit-scrollbar { display: none; }
  #ui-root .cx-panel, #ui-root .cx-insp {
    left: calc(var(--pad) + var(--sal)); right: calc(var(--pad) + var(--sar));
    width: auto; max-width: none;
    max-height: 50vh;
  }
  #ui-root .cx-insp { top: auto; bottom: calc(var(--pad) + var(--sab) + 62px); }
  #ui-root .cx-toasts { left: calc(var(--pad) + var(--sal)); right: calc(var(--pad) + var(--sar)); width: auto; bottom: calc(var(--pad) + var(--sab) + 62px); }
  #ui-root .cx-track-card { display: none; }
  #ui-root .cx-drawer { max-height: 42vh; }
  #ui-root .cx-grid { grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); }
  #ui-root .cx-tabs button { padding: 0 12px; font-size: 12px; }
  #ui-root .cx-tabs button .t { display: none; }
  #ui-root .cx-tabs button .g { font-size: 20px; }
}
@media (prefers-reduced-motion: reduce) {
  #ui-root *, #ui-root *::before, #ui-root *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; }
}
`;

let injected = false;

/** Inject the stylesheet exactly once. Safe to call from every panel. */
export function injectStyles(): void {
  if (injected || document.getElementById(STYLE_ID)) {
    injected = true;
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
  injected = true;
}

/** Remove the injected sheet — only used when the UI system is disposed. */
export function removeStyles(): void {
  document.getElementById(STYLE_ID)?.remove();
  injected = false;
}
