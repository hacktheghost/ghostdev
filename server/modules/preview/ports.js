'use strict';
// Which TCP ports the processes below a set of pids are listening on. The scan is the process
// inspector's (server/lib/inspector.js); these are its /proc functions under their old names.
const { listPorts, listeningSockets, descendants, parseAddress, loopbackFor } = require('../../lib/inspector');

module.exports = { listPorts, listeningSockets, descendants, parseAddress, loopbackFor };
