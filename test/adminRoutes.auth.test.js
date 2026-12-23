/**
 * Admin route auth integration smoke tests (no token → 401).
 * Run: npm test
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.SECRET_KEY = process.env.SECRET_KEY || 'test-secret-key-for-ci';
process.env.STRIPE_USE_SANDBOX = 'true';
process.env.STRIPE_SECRET_KEY_TEST = process.env.STRIPE_SECRET_KEY_TEST || 'sk_test_dummy';

const app = require('../app');

test('GET /users/admin/stats returns 401 without admin token', async () => {
  const res = await request(app).get('/users/admin/stats');
  assert.equal(res.status, 401);
});

test('GET /subscriptionHistory/admin/stats returns 401 without admin token', async () => {
  const res = await request(app).get('/subscriptionHistory/admin/stats');
  assert.equal(res.status, 401);
});

test('GET /health returns 200', async () => {
  const res = await request(app).get('/health');
  assert.equal(res.status, 200);
  assert.ok(res.body.message);
});