import express from 'express';
import helmet from 'helmet';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const hop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
function cleanHeaders(headers) {
  const forbidden = new Set(hop);
  for (const name of String(headers.connection || '').split(',')) forbidden.add(name.trim().toLowerCase());
  return Object.fromEntries(Object.entries(headers).filter(([name, value]) => !forbidden.has(name.toLowerCase()) && value !== undefined));
}
export function upstreamUrl(value, name) {
  if (!value) throw new Error(`${name} is required`);
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`${name} must be an HTTP(S) origin with a port`);
  return url;
}
export function proxyTo(target, timeoutMs = 600000) {
  const transport = target.protocol === 'https:' ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 8 });
  return (req, res) => {
    // Preserve raw body, query, HTTP method, authentication headers, response status and bytes.
    // Never retry a mutation and never accept an upstream address from a client.
    const fail = (error) => {
      if (res.destroyed) return;
      console.warn('StarClub upstream failed:', error.code || error.name || 'ERROR');
      if (res.headersSent) return res.destroy();
      res.status(503).json({ ok: false, error: 'UPSTREAM_UNAVAILABLE' });
    };
    const request = transport.request({
      hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || undefined,
      method: req.method, path: req.originalUrl, headers: cleanHeaders(req.headers), agent
    }, upstream => {
      res.statusCode = upstream.statusCode || 502;
      for (const [key, value] of Object.entries(cleanHeaders(upstream.headers))) res.setHeader(key, value);
      upstream.on('error', fail);
      upstream.pipe(res);
    });
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('Upstream timeout'), { code: 'UPSTREAM_TIMEOUT' })));
    request.on('error', fail);
    req.on('aborted', () => request.destroy());
    req.on('error', () => request.destroy());
    res.on('close', () => { if (!res.writableFinished) request.destroy(); });
    req.pipe(request);
  };
}
const adminRoutes = new Set(['/admin', '/admin/', '/admin-pc', '/admin-pc/', '/admin-desktop', '/admin-desktop/', '/admin.html', '/admin-desktop.html', '/admin.js', '/admin.css', '/admin-desktop.css']);
const isApi = p => p === '/api' || p.startsWith('/api/');
const isAdminApi = p => p === '/api/admin' || p.startsWith('/api/admin/');
export function createGateway({ role, workerUrl, adminUrl }) {
  if (!['miniapp', 'admin'].includes(role)) throw new Error('Invalid gateway role');
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({contentSecurityPolicy: false, crossOriginEmbedderPolicy: false}));
  const worker = proxyTo(upstreamUrl(workerUrl, 'CORE_API_URL'));
  const admin = role === 'miniapp' ? proxyTo(upstreamUrl(adminUrl, 'ADMIN_INTERNAL_URL')) : null;
  app.get('/__starclub_health', (_req, res) => res.json({ok: true, service: `starclub-${role}`}));
  // No JSON parser in the gateway: the unchanged worker applies the original 16 MB limit.
  app.use((req, res, next) => {
    const p = req.path.toLowerCase();
    if (role === 'miniapp' && (adminRoutes.has(p) || isAdminApi(p))) return admin(req, res);
    if (p === '/health' || isApi(p)) return worker(req, res);
    next();
  });
  if (role === 'admin') {
    app.get(['/admin', '/admin.html'], (_req,res) => res.sendFile(path.join(publicDir,'admin.html')));
    app.get(['/','/admin-pc','/admin-desktop','/admin-desktop.html'], (_req,res) => res.sendFile(path.join(publicDir,'admin-desktop.html')));
  }
  app.use(express.static(publicDir));
  if (role === 'miniapp') app.get('*', (_req,res) => res.sendFile(path.join(publicDir,'index.html')));
  else app.use((_req,res) => res.status(404).json({ok:false,error:'NOT_FOUND'}));
  return app;
}
