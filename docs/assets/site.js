// Download buttons: point them at the latest Windows setup. Its file name carries the version, so there is no
// fixed "latest" address. Until GitHub answers, or if it does not, they open the latest release page.
(() => {
  const links = document.querySelectorAll('[data-installer]');
  const note = document.querySelector('[data-release-note]');

  fetch('https://api.github.com/repos/jedbjorn/drive-it/releases/latest')
    .then((response) => (response.ok ? response.json() : Promise.reject(new Error(response.status))))
    .then((release) => {
      const version = release.tag_name.replace(/^v/, '');
      const setup = release.assets.find((asset) => asset.name === `DriveIt-${version}.exe`)
        ?? release.assets.find((asset) => asset.name === `DriveIt-${version}.msi`);
      if (!setup) {
        return;
      }

      links.forEach((link) => {
        link.href = setup.browser_download_url;
      });
      if (note) {
        note.textContent = `${release.name} · ${Math.round(setup.size / 1048576)} MB`;
        note.hidden = false;
      }
    })
    .catch(() => {});
})();

// Keep the watch link usable without JavaScript. Load the player only on a plain click.
(() => {
  const play = document.querySelector('.video-play');
  if (!play) return;
  const id = new URL(play.href).searchParams.get('v');
  if (!id) return;

  play.addEventListener('click', (event) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    const frame = document.createElement('iframe');
    frame.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1&rel=0&playsinline=1`;
    frame.title = 'Modeling the Eiffel Tower with Drive-It in Revit';
    frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    frame.allowFullscreen = true;
    play.closest('.video').replaceChildren(frame);
    frame.focus();
  });
})();

// Reveal sections as they scroll into view.
(() => {
  const groups = [
    ['.hero-copy > *', 70],
    ['.hero-shot', 0],
    ['.fact-grid > div', 80],
    ['.section-heading > *', 70],
    ['.stat', 70],
    ['.result-grid > figure', 90],
    ['.feature-card', 70],
    ['.step-grid > li', 90],
    ['.panel-grid > *', 100],
    ['.docs-intro > *', 60],
    ['.doc-links > a', 60],
    ['.download-card > *', 100],
  ];

  if (!('IntersectionObserver' in window) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return;
  }

  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) {
        continue;
      }

      const element = entry.target;
      const delay = Number.parseInt(element.style.getPropertyValue('--reveal-delay'), 10) || 0;
      element.classList.add('is-revealed');
      observer.unobserve(element);
      window.setTimeout(() => {
        element.classList.remove('is-revealed');
        element.removeAttribute('data-reveal');
        element.style.removeProperty('--reveal-delay');
      }, delay + 800);
    }
  }, {
    rootMargin: '0px 0px -8% 0px',
    threshold: 0.08,
  });

  for (const [selector, stagger] of groups) {
    document.querySelectorAll(selector).forEach((element, index) => {
      element.dataset.reveal = '';
      element.style.setProperty('--reveal-delay', `${Math.min(index, 2) * stagger}ms`);
      observer.observe(element);
    });
  }

  document.documentElement.classList.add('reveal-ready');
})();
