export const styles = `
:host {
  --bg: #ffffff;
  --surface: #f6f7f9;
  --surface-2: #eef0f3;
  --border: #dde1e6;
  --text: #1b1f24;
  --muted: #5d6670;
  --accent: #0a6ed1;
  --accent-soft: #e6f1fb;
  --good: #1a7f37;
  --good-soft: #e6f4ea;
  --warn: #9a6700;
  --warn-soft: #fff4d6;
  --bad: #c62828;
  --bad-soft: #fdecec;
  display: block;
  height: 100%;
  font: 13px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color: var(--text);
  background: var(--bg);
}
:host([dark]) {
  --bg: #16181b;
  --surface: #1f2226;
  --surface-2: #272b30;
  --border: #353a41;
  --text: #e8eaed;
  --muted: #9aa3ad;
  --accent: #5ab0ff;
  --accent-soft: #1b2c3d;
  --good: #57c27a;
  --good-soft: #17301f;
  --warn: #e0b341;
  --warn-soft: #33290f;
  --bad: #ff7b7b;
  --bad-soft: #3a1a1a;
}
* { box-sizing: border-box; }
.root { display: flex; flex-direction: column; height: 100%; min-height: 320px; }
header { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }
header .title { font-weight: 600; font-size: 14px; }
header .profile { color: var(--muted); font-size: 12px; margin-left: auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--muted); flex: none; }
.dot.live { background: var(--good); box-shadow: 0 0 0 3px var(--good-soft); }
.dot.connecting { background: var(--warn); }
.dot.error { background: var(--bad); }
.status-text { color: var(--muted); font-size: 12px; }
nav { display: flex; gap: 2px; padding: 0 8px; border-bottom: 1px solid var(--border); }
nav button { all: unset; cursor: pointer; padding: 8px 10px; color: var(--muted); border-bottom: 2px solid transparent; font-weight: 500; }
nav button[aria-selected="true"] { color: var(--text); border-bottom-color: var(--accent); }
nav button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
main { flex: 1; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 10px; }
.empty { color: var(--muted); text-align: center; padding: 32px 12px; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
.card h3 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); font-weight: 600; }
.card p { margin: 0; }
.card ul { margin: 0; padding-left: 18px; }
.card li + li { margin-top: 3px; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: var(--surface-2); color: var(--muted); }
.chip.good { background: var(--good-soft); color: var(--good); }
.chip.warn { background: var(--warn-soft); color: var(--warn); }
.chip.bad { background: var(--bad-soft); color: var(--bad); }
.suggested { background: var(--accent-soft); border-color: transparent; }
.suggested p { font-size: 14px; }
.row { display: flex; align-items: center; gap: 8px; margin-top: 8px; }
.btn { all: unset; cursor: pointer; font-size: 12px; font-weight: 600; color: var(--accent); padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); }
.btn:hover { border-color: var(--accent); }
.btn:focus-visible { outline: 2px solid var(--accent); }
.alert { background: var(--bad-soft); color: var(--bad); border-radius: 8px; padding: 8px 12px; font-weight: 600; }
.meta { color: var(--muted); font-size: 11px; display: flex; gap: 8px; align-items: center; }
.thinking::before { content: ""; display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--accent); margin-right: 6px; animation: pulse 1s infinite ease-in-out; }
@keyframes pulse { 0%, 100% { opacity: .25 } 50% { opacity: 1 } }
.ref b { font-weight: 600; }
.check { list-style: none; padding-left: 0 !important; }
.check li::before { content: "○ "; color: var(--muted); }
.check li.done::before { content: "● "; color: var(--good); }
.disclaimer { color: var(--muted); font-size: 11px; text-align: center; padding: 6px 12px 10px; border-top: 1px solid var(--border); }
.transcript { display: flex; flex-direction: column; gap: 6px; }
.bubble { max-width: 88%; padding: 6px 10px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); }
.bubble .who { font-size: 10px; font-weight: 700; color: var(--muted); letter-spacing: .04em; }
.bubble.AGENT { align-self: flex-end; background: var(--accent-soft); border-color: transparent; }
.bubble.partial { opacity: .65; font-style: italic; }
dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 4px 10px; }
dt { color: var(--muted); }
dd { margin: 0; }
@media (prefers-reduced-motion: reduce) { .thinking::before { animation: none; } }
`;
