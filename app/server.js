'use strict';

const path = require('path');
const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const client = require('prom-client');
const { User, Task } = require('./models');

const APP_COLOR = process.env.APP_COLOR || 'local';
const APP_VERSION = process.env.APP_VERSION || 'dev';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STATUSES = ['todo', 'in-progress', 'done'];
const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

// ---------- Prometheus metrics ----------
client.collectDefaultMetrics({ prefix: 'taskapp_' });
const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
});
const tasksCreated = new client.Counter({ name: 'tasks_created_total', help: 'Total tasks created' });
const authFailures = new client.Counter({ name: 'auth_failures_total', help: 'Total failed login attempts' });

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// ---------- Request metrics + structured JSON logs (scraped by Loki) ----------
app.use((req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const secs = Number(process.hrtime.bigint() - start) / 1e9;
    const route = req.route ? (req.baseUrl || '') + req.route.path : 'static_or_unmatched';
    httpDuration.labels(req.method, route, String(res.statusCode)).observe(secs);
    const quiet = ['/health', '/ready', '/metrics'].includes(route);
    if (!quiet && process.env.NODE_ENV !== 'test') {
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
          method: req.method,
          path: req.originalUrl.split('?')[0],
          status: res.statusCode,
          duration_ms: Math.round(secs * 1000),
          color: APP_COLOR,
        })
      );
    }
  });
  next();
});

// ---------- Helpers ----------
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const signToken = (user) =>
  jwt.sign({ sub: String(user._id), email: user.email }, process.env.JWT_SECRET, { expiresIn: '8h' });

function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'Missing bearer token' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = { id: payload.sub, email: payload.email };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// Validates and whitelists task fields. Returns { error } or { value }.
function parseTaskInput(body, { partial }) {
  const out = {};
  const b = body || {};
  if (b.title !== undefined || !partial) {
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (!title || title.length > 200) return { error: 'title is required (max 200 chars)' };
    out.title = title;
  }
  if (b.description !== undefined) {
    if (typeof b.description !== 'string' || b.description.length > 2000) {
      return { error: 'description must be a string (max 2000 chars)' };
    }
    out.description = b.description;
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) return { error: `status must be one of: ${STATUSES.join(', ')}` };
    out.status = b.status;
  }
  if (partial && Object.keys(out).length === 0) return { error: 'No updatable fields supplied' };
  return { value: out };
}

// ---------- Operational endpoints ----------
// Liveness: process is up. Must NOT depend on the database (avoids restart storms).
app.get('/health', (req, res) => res.json({ status: 'ok', color: APP_COLOR, uptime: process.uptime() }));

// Readiness: can serve traffic only when MongoDB is connected.
app.get('/ready', (req, res) => {
  const ok = mongoose.connection.readyState === 1;
  res.status(ok ? 200 : 503).json({ ready: ok });
});

app.get('/metrics', wrap(async (req, res) => {
  res.set('Content-Type', client.register.contentType);
  res.send(await client.register.metrics());
}));

app.get('/api/info', (req, res) => res.json({ color: APP_COLOR, version: APP_VERSION }));

// ---------- Auth ----------
app.post('/api/auth/register', wrap(async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'A valid email is required' });
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: 'Password must be 8-72 characters' });
  }
  if (await User.findOne({ email })) return res.status(409).json({ error: 'Email already registered' });
  const passwordHash = await bcrypt.hash(password, 10);
  const user = await User.create({ email, passwordHash });
  return res.status(201).json({ token: signToken(user), user: { id: String(user._id), email: user.email } });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const user = await User.findOne({ email });
  // Always run bcrypt to keep timing similar for unknown users.
  const valid = await bcrypt.compare(password, user ? user.passwordHash : DUMMY_HASH);
  if (!user || !valid) {
    authFailures.inc();
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  return res.json({ token: signToken(user), user: { id: String(user._id), email: user.email } });
}));

// ---------- Tasks CRUD ----------
app.get('/api/tasks', requireAuth, wrap(async (req, res) => {
  const tasks = await Task.find({ owner: req.user.id }).sort({ createdAt: -1 });
  res.json(tasks);
}));

app.post('/api/tasks', requireAuth, wrap(async (req, res) => {
  const { error, value } = parseTaskInput(req.body, { partial: false });
  if (error) return res.status(400).json({ error });
  const task = await Task.create({
    title: value.title,
    description: value.description || '',
    status: value.status || 'todo',
    owner: req.user.id,
  });
  tasksCreated.inc();
  res.status(201).json(task);
}));

app.put('/api/tasks/:id', requireAuth, wrap(async (req, res) => {
  const { error, value } = parseTaskInput(req.body, { partial: true });
  if (error) return res.status(400).json({ error });
  const task = await Task.findOneAndUpdate(
    { _id: req.params.id, owner: req.user.id },
    value,
    { new: true, runValidators: true }
  );
  if (!task) return res.status(404).json({ error: 'Task not found' });
  return res.json(task);
}));

app.delete('/api/tasks/:id', requireAuth, wrap(async (req, res) => {
  const task = await Task.findOneAndDelete({ _id: req.params.id, owner: req.user.id });
  if (!task) return res.status(404).json({ error: 'Task not found' });
  return res.status(204).end();
}));

// ---------- Static frontend + fallbacks ----------
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
  if (err.name === 'CastError' || err.name === 'ValidationError') return res.status(400).json({ error: 'Invalid input' });
  if (err.code === 11000) return res.status(409).json({ error: 'Duplicate value' });
  if (process.env.NODE_ENV !== 'test') {
    console.error(JSON.stringify({ level: 'error', msg: err.message, stack: err.stack }));
  }
  return res.status(500).json({ error: 'Internal server error' });
});

/* istanbul ignore next */
async function start() {
  const missing = ['JWT_SECRET', 'MONGO_URI'].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  const port = Number(process.env.PORT) || 3000;
  const server = app.listen(port, () =>
    console.log(JSON.stringify({ level: 'info', msg: `listening on ${port}`, color: APP_COLOR, version: APP_VERSION }))
  );
  const shutdown = () => {
    server.close(async () => {
      await mongoose.connection.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

/* istanbul ignore next */
if (require.main === module) {
  start().catch((err) => {
    console.error(`Startup failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = app;
