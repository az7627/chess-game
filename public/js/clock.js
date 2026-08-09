(function () {
  function pad(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function update(el, ms) {
    if (!el) return;
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    el.textContent = h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
    el.classList.remove('warn', 'low');
    if (total <= 10) el.classList.add('low');
    else if (total <= 60) el.classList.add('warn');
  }

  window.Clock = { update };
})();