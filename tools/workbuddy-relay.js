#!/usr/bin/env node
// workbuddy local relay: pi -> 127.0.0.1:18445 -> https://www.workbuddy.cn/v2
// ROOT CAUSE (bisected 2026-11-26): the gateway rejects OpenAI's 'developer'
// message role with a misleading 11128 "Illegal API invocation from an
// unapproved channel". pi sends role:developer when the model entry has
// reasoning:true. Relay rewrites developer->system before forwarding. stdlib only.
// Persistence: launch with nohup; baseUrl in models.json = http://127.0.0.1:18445/v2
const http = require('http');
const https = require('https');
const TARGET = 'www.workbuddy.cn';
http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    let body = Buffer.concat(chunks);
    try {
      const j = JSON.parse(body);
      let changed = false;
      for (const m of j.messages || []) if (m.role === 'developer') { m.role = 'system'; changed = true; }
      if (changed) body = Buffer.from(JSON.stringify(j));
    } catch (_) {}
    const headers = { ...req.headers };
    delete headers.host; delete headers.connection; delete headers['content-length']; // body may be rewritten
    headers.host = TARGET;
    const preq = https.request({ host: TARGET, path: req.url, method: req.method, headers }, pres => {
      res.writeHead(pres.statusCode, pres.headers);
      pres.on('data', d => res.write(d));
      pres.on('end', () => res.end());
    });
    preq.on('error', e => { res.writeHead(502, {'content-type':'application/json'}); res.end(JSON.stringify({relay_error: e.message})); });
    preq.end(body);
  });
}).listen(18445, '127.0.0.1', () => console.log('workbuddy relay on 127.0.0.1:18445'));
