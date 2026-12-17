(() => {
  const root = document.documentElement;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const key = 'trinh-motion';
  let paused = false;
  let toggle;
  try { paused = localStorage.getItem(key) === 'off'; } catch {}

  function sync() {
    root.classList.toggle('motion-on', !paused && !reduced.matches);
    root.classList.toggle('motion-off', paused || reduced.matches);
    if (!toggle) return;
    toggle.hidden = reduced.matches;
    toggle.title = paused ? 'Bật hiệu ứng chuyển động' : 'Tắt hiệu ứng chuyển động';
    toggle.setAttribute('aria-label', toggle.title);
    toggle.querySelector('path').setAttribute('d', paused ? 'M7 4v16l13-8Z' : 'M6 5h4v14H6zm8 0h4v14h-4z');
  }

  sync();
  reduced.addEventListener('change', sync);
  window.addEventListener('storage', event => {
    if (event.key === key) {
      paused = event.newValue === 'off';
      sync();
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'motion-toggle';
    toggle.innerHTML = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="currentColor"><path/></svg>';
    toggle.addEventListener('click', () => {
      paused = !paused;
      try { localStorage.setItem(key, paused ? 'off' : 'on'); } catch {}
      sync();
    });
    const hero = document.getElementById('hero');
    if (hero) hero.append(toggle);
    else document.getElementById('userHeaderArea')?.before(toggle);
    sync();

    const photo = document.querySelector('.teacher-photo');
    if (!photo) return;
    const fine = matchMedia('(hover:hover) and (pointer:fine)');
    photo.addEventListener('pointermove', event => {
      if (paused || reduced.matches || !fine.matches) return;
      const rect = photo.getBoundingClientRect();
      const x = (event.clientX - rect.left) / rect.width;
      const y = (event.clientY - rect.top) / rect.height;
      photo.style.setProperty('--tilt-x', (0.5 - y) * 9 + 'deg');
      photo.style.setProperty('--tilt-y', (x - 0.5) * 11 + 'deg');
      photo.style.setProperty('--shine', x * 100 + '%');
    });
    photo.addEventListener('pointerleave', () => {
      for (const prop of ['--tilt-x','--tilt-y','--shine']) photo.style.removeProperty(prop);
    });
  });
})();
