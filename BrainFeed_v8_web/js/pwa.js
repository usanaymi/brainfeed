/* BrainFeed als installierbare Web-App: Service Worker + dauerhafter Speicher. */
(function () {
  'use strict';

  var secure = window.isSecureContext || location.hostname === 'localhost' || location.hostname === '127.0.0.1';

  // Offline-Fähigkeit (nur über https oder localhost, nicht beim Öffnen als Datei)
  if (secure && 'serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () { /* App läuft auch ohne */ });
    });
  }

  // Lernstand liegt im Browser-Speicher: um dauerhafte Speicherung bitten,
  // damit der Browser ihn bei Platzmangel nicht automatisch löscht.
  if (navigator.storage && typeof navigator.storage.persist === 'function') {
    navigator.storage.persisted().then(function (already) {
      if (!already) return navigator.storage.persist();
    }).catch(function () {});
  }
})();
