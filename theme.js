/* ACA Course Project · theme switch. Loaded in <head> so the theme is set before paint. */
(function () {
  var KEY = 'aca-theme';
  var root = document.documentElement;
  var query = window.matchMedia('(prefers-color-scheme: light)');

  function stored() {
    try {
      var value = localStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch (error) {
      return null;
    }
  }

  function system() {
    return query.matches ? 'light' : 'dark';
  }

  // ?theme=light|dark wins once, so a page can be linked or captured in one theme.
  function fromUrl() {
    var match = /[?&]theme=(light|dark)(&|$)/.exec(window.location.search);
    return match ? match[1] : null;
  }

  function themeColor(theme) {
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'light' ? '#f6f8f3' : '#090d10');
  }

  function label(theme) {
    var toggles = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < toggles.length; i++) {
      var next = theme === 'light' ? 'dark' : 'light';
      toggles[i].setAttribute('aria-label', 'Switch to ' + next + ' theme');
      toggles[i].setAttribute('title', 'Switch to ' + next + ' theme');
    }
  }

  function apply(theme) {
    root.setAttribute('data-theme', theme);
    themeColor(theme);
    label(theme);
  }

  apply(fromUrl() || stored() || system());

  document.addEventListener('DOMContentLoaded', function () {
    label(root.getAttribute('data-theme'));
    var toggles = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < toggles.length; i++) {
      toggles[i].addEventListener('click', function () {
        var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
        try { localStorage.setItem(KEY, next); } catch (error) {}
        apply(next);
      });
    }
  });

  var follow = function () {
    if (!stored()) apply(system());
  };
  if (query.addEventListener) query.addEventListener('change', follow);
  else if (query.addListener) query.addListener(follow);
})();
