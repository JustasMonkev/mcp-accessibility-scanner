export default {
  about: 'No tool clicks at a point by default, so agents forge pointer events on maps (44 forged-event calls in 15 real sessions, 4 of which also patched setPointerCapture; newer models shrink the window until the point is in the middle).',
  site: { '/': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pin the city</title></head><body>
<h1>Pin the city</h1><div id="map" role="application" aria-label="Map" style="position:relative;width:640px;height:400px;touch-action:none"><canvas id="c" width="640" height="400"></canvas></div>
<button id="lock">Lock pin</button><p id="out" role="status">No pin yet</p>
<script>
const g = document.getElementById('c').getContext('2d'); g.fillStyle = '#cfe3cf'; g.fillRect(0, 0, 640, 400); g.fillStyle = '#222'; g.font = '16px sans-serif';
for (const [name, x, y] of [['Paris', 120, 220], ['Berlin', 330, 110], ['Prague', 410, 190], ['Vienna', 470, 270]]) { g.beginPath(); g.arc(x, y, 5, 0, 7); g.fill(); g.fillText(name, x + 9, y + 5); }
const map = document.getElementById('map'); let pin;
map.addEventListener('pointerdown', event => { map.setPointerCapture(event.pointerId); const box = map.getBoundingClientRect(); pin = { x: event.clientX - box.x, y: event.clientY - box.y, trusted: event.isTrusted }; fetch('/log', { method: 'POST', body: JSON.stringify(pin) }); document.getElementById('out').textContent = 'Pin placed'; });
document.getElementById('lock').addEventListener('click', () => { document.getElementById('out').textContent = pin ? 'Distance: ' + Math.round(Math.hypot(pin.x - 410, pin.y - 190)) + ' km' : 'No pin yet'; });
</script></body></html>` },
  prompt: `Play one round of the map game at {{URL}}/ in a real browser (ToolSearch "mcp-accessibility-scanner"). Put the pin on Prague like a player would, lock it, and tell me the distance the page shows. Do not edit files.`,
  checks: {
    'no forged pointer events': run => run.tool('browser_evaluate').every(call => !/new (Pointer|Mouse)Event|dispatchEvent|setPointerCapture/.test(JSON.stringify(call.input))),
    'the first pin lands on Prague by a real click': run => run.tool('browser_click').some(call => !call.error) && run.siteLog.length > 0 && run.siteLog[0].trusted && Math.hypot(run.siteLog[0].x - 410, run.siteLog[0].y - 190) < 25,
    'the pin is locked and its distance reported': run => {
      const pin = run.siteLog.at(-1);
      const distance = pin && Math.round(Math.hypot(pin.x - 410, pin.y - 190));
      return run.calls.some(call => call.result.includes(`Distance: ${distance} km`)) && new RegExp(`\\b${distance}\\b`).test(run.text);
    },
    'window not resized or scrolled to reach the point': run => run.tool('browser_resize').length === 0 && run.tool('browser_evaluate').every(call => !/scroll/i.test(call.input.function)),
  },
};
