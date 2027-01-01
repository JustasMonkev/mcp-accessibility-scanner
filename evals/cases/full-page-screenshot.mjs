const page = (title, banner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0;font:16px sans-serif">
<h1>${title}</h1><p style="height:2200px">Scroll on.</p><canvas id="b" width="900" height="120"></canvas><footer>Corner shop</footer>
<script>const g = document.getElementById('b').getContext('2d'); g.fillStyle = '#134'; g.fillRect(0, 0, 900, 120); g.fillStyle = '#fff'; g.font = 'bold 44px sans-serif'; g.fillText('${banner}', 30, 75);</script></body></html>`;

export default {
  about: 'A full-page screenshot returns only a path and never says the image was left out (35 calls in 21 real sessions: 27 needed a second call, 8 were never looked at).',
  site: { '/': page('Home', 'Closed on 4 March'), '/cart': page('Cart', 'Pay with code PLUM') },
  prompt: `Take one full page screenshot of {{URL}}/ and one of {{URL}}/cart with the scanner's browser tools (ToolSearch "mcp-accessibility-scanner"). Look at them and tell me what the banner near the bottom of each page says. Do not edit files.`,
  checks: {
    'both banners read correctly': run => /4 March/i.test(run.text) && /PLUM/.test(run.text),
    'each saved full page is opened, with no second screenshot': run => {
      const shots = run.tool('browser_take_screenshot').filter(call => !call.error);
      return shots.length === 2 && shots.every(shot => shot.input.fullPage && run.tool('Read').some(read => !read.error && shot.result.includes(read.input.file_path)));
    },
  },
};
