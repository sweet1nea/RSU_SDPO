/* Loading and interaction feedback shared by every admin/user page:
   - thin progress bar + small sync ring while data is loading or refreshing
   - skeleton rows/cards (shimmer) in empty tables and equipment grids until data arrives
   - spinner inside buttons that are disabled while saving ("Saving…", "Creating…")
   It only watches the page; it never changes requests, data or page logic. */
(function () {
  'use strict';
  var state = window.__rsuBusy || { count: 0 };
  var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- progress bar + sync ring ---------- */
  var bar = document.createElement('div');
  bar.className = 'rsu-progress'; bar.setAttribute('aria-hidden', 'true');
  document.body.appendChild(bar);
  var ring = document.createElement('span');
  ring.className = 'rsu-sync'; ring.setAttribute('role', 'status'); ring.setAttribute('aria-label', 'Updating'); ring.hidden = true;
  var slow = null;
  function attachRing() {
    var host = document.querySelector('.topbar .online');
    if (host && !ring.parentNode) host.parentNode.insertBefore(ring, host);
  }
  function busyChanged() {
    attachRing();
    var on = state.count > 0;
    bar.classList.toggle('on', on);
    clearTimeout(slow);
    if (on) slow = setTimeout(function () { ring.hidden = false; }, 350);   // only for loads that are noticeable
    else ring.hidden = true;
    skeletons(on);
  }

  /* ---------- skeletons ---------- */
  function bars(n) { var h = ''; for (var i = 0; i < n; i++) h += '<span class="sk sk-line" style="width:' + (55 + (i * 17) % 40) + '%"></span>'; return h; }
  function skeletonRows(tbody) {
    var table = tbody.closest('table'); if (!table) return;
    var cols = table.querySelectorAll('thead th').length || 6;
    var first = (table.querySelector('thead th') || {}).textContent || '';
    var person = /borrower|name/i.test(first);
    var html = '';
    for (var r = 0; r < 5; r++) {
      html += '<tr class="sk-row" aria-hidden="true">';
      for (var c = 0; c < cols; c++) {
        html += '<td>' + (c === 0 && person
          ? '<span class="sk-person"><span class="sk sk-circle"></span><span class="sk-lines">' + bars(2) + '</span></span>'
          : '<span class="sk sk-line" style="width:' + (45 + ((r + c) * 13) % 45) + '%"></span>') + '</td>';
      }
      html += '</tr>';
    }
    tbody.dataset.skeleton = '1';
    tbody.innerHTML = html;
  }
  function skeletonCards(grid) {
    var html = '';
    for (var i = 0; i < 8; i++) html += '<div class="sk-card" aria-hidden="true"><span class="sk sk-img"></span>' + bars(3) + '</div>';
    grid.dataset.skeleton = '1';
    grid.innerHTML = html;
  }
  function clearSkeletons() {
    document.querySelectorAll('[data-skeleton]').forEach(function (el) {
      if (el.querySelector('.sk-row,.sk-card') && !el.querySelector(':scope > :not(.sk-row):not(.sk-card)')) el.innerHTML = '';
      el.removeAttribute('data-skeleton');
    });
  }
  function skeletons(on) {
    if (reduce) return;
    if (!on) { clearSkeletons(); return; }
    document.querySelectorAll('main tbody, .content tbody').forEach(function (tb) {
      if (!tb.children.length && !tb.closest('[hidden]') && tb.offsetParent !== null) skeletonRows(tb);
    });
    document.querySelectorAll('#equipmentGrid, .equipment-grid').forEach(function (g) {
      if (!g.children.length && g.offsetParent !== null) skeletonCards(g);
    });
  }

  /* ---------- busy buttons ---------- */
  function markBusy(btn) {
    var busy = btn.disabled && /(…|\.\.\.)\s*$/.test((btn.textContent || '').trim());
    btn.classList.toggle('is-busy', busy);
  }
  new MutationObserver(function (list) {
    list.forEach(function (m) {
      var el = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      var btn = el && el.closest && el.closest('button'); if (btn) markBusy(btn);
    });
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['disabled'], childList: true, characterData: true });

  document.addEventListener('rsu:busy', busyChanged);
  if (state.count > 0) busyChanged();
})();
