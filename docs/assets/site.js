(function () {
  var KEY = 'xxy-docs-theme';
  var root = document.documentElement;

  function systemDark() {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function readMode() {
    var query = '';
    try { query = new URLSearchParams(location.search).get('theme') || ''; } catch (e) {}
    if (query === 'dark' || query === 'light') return query;
    try {
      var saved = localStorage.getItem(KEY);
      if (saved === 'dark' || saved === 'light') return saved;
    } catch (e) {}
    return 'system';
  }

  function isDark(mode) {
    return mode === 'dark' || (mode !== 'light' && systemDark());
  }

  function apply(mode) {
    var dark = isDark(mode);
    root.classList.toggle('theme-dark', dark);
    root.classList.toggle('theme-light', !dark);
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.style.colorScheme = dark ? 'dark' : 'light';
    var btn = document.getElementById('themeToggle');
    if (!btn) return;
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
    btn.setAttribute('aria-label', dark ? '切换到浅色模式' : '切换到深色模式');
    var label = btn.querySelector('[data-theme-label]');
    if (label) label.textContent = dark ? '深色' : '浅色';
  }

  var mode = readMode();
  apply(mode);
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reduceMotion) root.classList.add('js');

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  ready(function () {
    apply(mode);

    var toggle = document.getElementById('themeToggle');
    if (toggle) {
      toggle.addEventListener('click', function () {
        mode = isDark(mode) ? 'light' : 'dark';
        try { localStorage.setItem(KEY, mode); } catch (e) {}
        apply(mode);
      });
    }

    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) {
      mq.addEventListener('change', function () {
        if (mode === 'system') apply(mode);
      });
    }

    var menu = document.getElementById('menuBtn');
    var nav = document.getElementById('siteNav');
    function closeNav() {
      if (!nav) return;
      nav.classList.remove('open');
      if (menu) menu.setAttribute('aria-expanded', 'false');
    }
    if (menu && nav) {
      menu.addEventListener('click', function () {
        var open = nav.classList.toggle('open');
        menu.setAttribute('aria-expanded', open ? 'true' : 'false');
      });
      nav.addEventListener('click', function (event) {
        if (event.target.closest('a')) closeNav();
      });
      document.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') closeNav();
      });
    }

    document.querySelectorAll('[data-copy]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var text = btn.getAttribute('data-copy') || '';
        var done = function () {
          var old = btn.textContent;
          btn.textContent = '已复制';
          window.setTimeout(function () { btn.textContent = old; }, 1400);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(function () { fallback(text, done); });
        } else {
          fallback(text, done);
        }
      });
    });

    var links = document.querySelectorAll('#siteNav a[href^="#"]');
    var sections = [];
    links.forEach(function (link) {
      var id = link.getAttribute('href').slice(1);
      var section = document.getElementById(id);
      if (section) sections.push({ link: link, section: section });
    });
    var reveals = document.querySelectorAll('.reveal');
    if (!reduceMotion && reveals.length && 'IntersectionObserver' in window) {
      var revealObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('is-in');
          revealObserver.unobserve(entry.target);
        });
      }, { rootMargin: '0px 0px -8% 0px', threshold: 0.12 });
      reveals.forEach(function (node) { revealObserver.observe(node); });
    } else {
      reveals.forEach(function (node) { node.classList.add('is-in'); });
    }

    if (sections.length && 'IntersectionObserver' in window) {
      var observer = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          sections.forEach(function (item) {
            var on = item.section === entry.target;
            if (on) item.link.setAttribute('aria-current', 'true');
            else item.link.removeAttribute('aria-current');
          });
        });
      }, { rootMargin: '-40% 0px -50% 0px', threshold: 0.01 });
      sections.forEach(function (item) { observer.observe(item.section); });
    }
  });

  function fallback(text, done) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    try { document.execCommand('copy'); done(); } catch (e) {}
    document.body.removeChild(area);
  }
})();
