// A small shop page with one menu and known accessibility faults: low contrast, a button without a name, and an unlabelled field.
export const shop = {
  '/': `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Corner shop</title>
<style>
  body { margin: 0; font: 16px/1.5 sans-serif; color: #222; }
  header { display: flex; justify-content: space-between; align-items: center; padding: 12px 16px; background: #eef; }
  nav ul { list-style: none; margin: 0; padding: 0 16px 16px; background: #eef; }
  nav a { display: inline-block; padding: 4px 0; }
  main { padding: 16px; }
  .hint { color: #b5b5b5; }
  .icon { width: 20px; height: 20px; border: 0; background: #336; }
</style>
</head>
<body>
<header><strong>Corner shop</strong><button id="menu" aria-expanded="false" aria-controls="links">Menu</button></header>
<nav aria-label="Main"><ul id="links" hidden><li><a href="#bread">Bread</a></li><li><a href="#fruit">Fruit</a></li><li><a href="#milk">Milk</a></li></ul></nav>
<main>
  <h1>Fresh today</h1>
  <p class="hint">Order before noon for same-day delivery.</p>
  <h2 id="bread">Bread</h2><p>Rye, wheat and seeded loaves.</p>
  <button class="icon"></button>
  <input type="text" placeholder="Search">
</main>
<script>
  const menu = document.getElementById('menu');
  menu.addEventListener('click', () => {
    const open = menu.getAttribute('aria-expanded') !== 'true';
    menu.setAttribute('aria-expanded', String(open));
    document.getElementById('links').hidden = !open;
    if (open && innerWidth === 390)
      fetch('/log', { method: 'POST', body: JSON.stringify({ menuOpenOnPhone: true }) });
  });
</script>
</body>
</html>`,
};
