#!/usr/bin/env node
// Ubiquitous Garbanzo web server: serves the web UI and media over HTTP.
// All the real work happens in lib/core.js. Zero dependencies.
//
//   node server.js [media-dir]        (default: ./media, or $MEDIA_DIR)
//   PORT=8080 HOST=0.0.0.0 node server.js ~/Pictures/inbox

'use strict';

const http = require('node:http');
const { Readable } = require('node:stream');
const { createCore, HttpError } = require('./lib/core');

const ROOT = process.argv[2] || process.env.MEDIA_DIR || 'media';
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

const core = createCore(ROOT);

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const onData = (chunk) => {
      size += chunk.length;
      if (size <= limit) { chunks.push(chunk); return; }
      // Discard the rest (without buffering it) so the 413 answer can still be sent.
      req.off('data', onData);
      req.resume();
      reject(new HttpError(413, 'Body too large'));
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const answer = await core.handle({
    method: req.method,
    pathname: url.pathname,
    searchParams: url.searchParams,
    headers: { range: req.headers.range },
    readBody: (limit) => readBody(req, limit),
  });
  res.writeHead(answer.status, answer.headers);
  if (answer.body instanceof Readable) {
    answer.body.on('error', () => res.destroy());
    answer.body.pipe(res);
  } else {
    res.end(answer.body ?? undefined);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Ubiquitous Garbanzo is sorting: ${core.root}`);
  console.log(`Open http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

// Exit promptly on `docker stop` (SIGTERM) and Ctrl+C.
// Moves are single renames, so there is nothing to flush.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
