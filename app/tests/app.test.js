'use strict';

process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-123456';
process.env.NODE_ENV = 'test';

// In-memory fake of the Mongoose models: tests are deterministic and need no database.
jest.mock('../models', () => {
  let seq = 0;
  const users = [];
  const tasks = [];
  const id = () => String(++seq).padStart(24, '0');
  const castError = () => Object.assign(new Error('Cast failed'), { name: 'CastError' });

  const User = {
    findOne: async ({ email }) => users.find((u) => u.email === email) || null,
    create: async (data) => {
      const u = { _id: id(), ...data };
      users.push(u);
      return u;
    },
  };

  const Task = {
    find: (q) => ({
      sort: async () =>
        tasks.filter((t) => String(t.owner) === String(q.owner)).sort((a, b) => b.createdAt - a.createdAt),
    }),
    create: async (data) => {
      const t = { _id: id(), ...data, createdAt: ++seq };
      tasks.push(t);
      return t;
    },
    findOneAndUpdate: async (q, update) => {
      if (q._id === 'bad-id') throw castError();
      const t = tasks.find((x) => x._id === q._id && String(x.owner) === String(q.owner));
      if (!t) return null;
      Object.assign(t, update);
      return t;
    },
    findOneAndDelete: async (q) => {
      const idx = tasks.findIndex((x) => x._id === q._id && String(x.owner) === String(q.owner));
      if (idx === -1) return null;
      return tasks.splice(idx, 1)[0];
    },
  };

  return { User, Task };
});

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');

let n = 0;
const newCreds = () => ({ email: `user${++n}@example.com`, password: 'Passw0rd!123' });

async function registerUser() {
  const creds = newCreds();
  const res = await request(app).post('/api/auth/register').send(creds);
  return { ...creds, token: res.body.token };
}

describe('operational endpoints', () => {
  test('GET /health returns ok', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  test('GET /ready is 503 when DB is not connected', async () => {
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.ready).toBe(false);
  });

  test('GET /ready is 200 when DB is connected', async () => {
    Object.defineProperty(mongoose.connection, 'readyState', { get: () => 1, configurable: true });
    try {
      const res = await request(app).get('/ready');
      expect(res.status).toBe(200);
    } finally {
      delete mongoose.connection.readyState;
    }
  });

  test('GET /api/info returns color and version', async () => {
    const res = await request(app).get('/api/info');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('color');
    expect(res.body).toHaveProperty('version');
  });

  test('GET /metrics exposes prometheus metrics', async () => {
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('taskapp_process_cpu');
    expect(res.text).toContain('tasks_created_total');
    expect(res.text).toContain('http_request_duration_seconds');
  });

  test('unknown API route returns 404 JSON', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
  });

  test('malformed JSON returns 400', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(res.status).toBe(400);
  });
});

describe('auth', () => {
  test('register succeeds and returns a token', async () => {
    const res = await request(app).post('/api/auth/register').send(newCreds());
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.email).toMatch(/@example\.com$/);
  });

  test('register rejects invalid email', async () => {
    const res = await request(app).post('/api/auth/register').send({ email: 'nope', password: 'Passw0rd!123' });
    expect(res.status).toBe(400);
  });

  test('register rejects short password', async () => {
    const res = await request(app).post('/api/auth/register').send({ email: 'short@example.com', password: '123' });
    expect(res.status).toBe(400);
  });

  test('register rejects duplicate email', async () => {
    const creds = newCreds();
    await request(app).post('/api/auth/register').send(creds);
    const res = await request(app).post('/api/auth/register').send(creds);
    expect(res.status).toBe(409);
  });

  test('login succeeds with correct credentials', async () => {
    const creds = newCreds();
    await request(app).post('/api/auth/register').send(creds);
    const res = await request(app).post('/api/auth/login').send(creds);
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
  });

  test('login fails with wrong password', async () => {
    const creds = newCreds();
    await request(app).post('/api/auth/register').send(creds);
    const res = await request(app).post('/api/auth/login').send({ ...creds, password: 'WrongPassword1' });
    expect(res.status).toBe(401);
  });

  test('login fails for unknown user', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: 'ghost@example.com', password: 'Passw0rd!123' });
    expect(res.status).toBe(401);
  });
});

describe('tasks CRUD', () => {
  test('requires authentication', async () => {
    expect((await request(app).get('/api/tasks')).status).toBe(401);
  });

  test('rejects an invalid token', async () => {
    const res = await request(app).get('/api/tasks').set('Authorization', 'Bearer not.a.token');
    expect(res.status).toBe(401);
  });

  test('create, list, update, delete lifecycle', async () => {
    const { token } = await registerUser();
    const auth = { Authorization: `Bearer ${token}` };

    const created = await request(app).post('/api/tasks').set(auth).send({ title: 'Write report', description: 'capstone' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('todo');
    const taskId = created.body._id;

    const list = await request(app).get('/api/tasks').set(auth);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);

    const updated = await request(app).put(`/api/tasks/${taskId}`).set(auth).send({ status: 'done' });
    expect(updated.status).toBe(200);
    expect(updated.body.status).toBe('done');

    const deleted = await request(app).delete(`/api/tasks/${taskId}`).set(auth);
    expect(deleted.status).toBe(204);

    const after = await request(app).get('/api/tasks').set(auth);
    expect(after.body).toHaveLength(0);
  });

  test('create validates title and status', async () => {
    const { token } = await registerUser();
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request(app).post('/api/tasks').set(auth).send({ description: 'x' })).status).toBe(400);
    expect((await request(app).post('/api/tasks').set(auth).send({ title: 'ok', status: 'bogus' })).status).toBe(400);
    expect((await request(app).post('/api/tasks').set(auth).send({ title: 'ok', description: 42 })).status).toBe(400);
  });

  test('update with no valid fields returns 400', async () => {
    const { token } = await registerUser();
    const res = await request(app).put('/api/tasks/000000000000000000000999').set({ Authorization: `Bearer ${token}` }).send({});
    expect(res.status).toBe(400);
  });

  test('update/delete of a missing task returns 404', async () => {
    const { token } = await registerUser();
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request(app).put('/api/tasks/000000000000000000000999').set(auth).send({ title: 'x' })).status).toBe(404);
    expect((await request(app).delete('/api/tasks/000000000000000000000999').set(auth)).status).toBe(404);
  });

  test('malformed id is rejected with 400', async () => {
    const { token } = await registerUser();
    const res = await request(app).put('/api/tasks/bad-id').set({ Authorization: `Bearer ${token}` }).send({ title: 'x' });
    expect(res.status).toBe(400);
  });

  test("users cannot see or modify each other's tasks", async () => {
    const a = await registerUser();
    const b = await registerUser();
    const created = await request(app).post('/api/tasks').set({ Authorization: `Bearer ${a.token}` }).send({ title: 'private' });
    const bList = await request(app).get('/api/tasks').set({ Authorization: `Bearer ${b.token}` });
    expect(bList.body).toHaveLength(0);
    const bDelete = await request(app).delete(`/api/tasks/${created.body._id}`).set({ Authorization: `Bearer ${b.token}` });
    expect(bDelete.status).toBe(404);
  });
});
