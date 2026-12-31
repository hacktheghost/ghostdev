// First script of every page the app shows in a frame (sw.js puts it there): its websockets
// go through the tunnel that the page around it holds.
(function () {
  'use strict';
  var relay = null;
  try { relay = window.top !== window && window.top.__ghostRelay; } catch (e) { /* not our page */ }
  if (!relay) return;
  window.WebSocket = relay.socketFor(window);
  window.EventSource = relay.EventSource;
})();
