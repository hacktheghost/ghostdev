'use strict';
// Loaded into the application's server by the smoke test (NODE_OPTIONS=--require): writes one
// line per answer, "<method> <path without its query> <status>", to GHOSTDEV_SMOKE_TRACE. It is
// how the test sees what the window asked for and got.
const fs = require('fs');
const http = require('http');

const file = process.env.GHOSTDEV_SMOKE_TRACE;
if (file && /[\\/]server[\\/]index\.js$/.test(process.argv[1] || '')) {
  const { emit } = http.Server.prototype;
  http.Server.prototype.emit = function (type, req, res, ...more) {
    if (type === 'request') {
      const line = `${req.method} ${req.url.split('?')[0]}`;
      const { writeHead } = res;
      res.writeHead = function (status, ...rest) {
        fs.appendFileSync(file, `${line} ${status}\n`);
        return writeHead.call(this, status, ...rest);
      };
    }
    return emit.call(this, type, req, res, ...more);
  };
}
