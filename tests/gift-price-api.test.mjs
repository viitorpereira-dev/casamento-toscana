import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { onRequestPost } from '../functions/api/admin/data.js';
import { createAdminSession } from '../functions/_shared.js';

const listId = '10000000-0000-0000-0000-000000000001';
const env = {
  SUPABASE_URL: 'https://test.supabase.invalid',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  ADMIN_SESSION_SECRET: 'test-session-secret',
  MERCADO_PAGO_ACCESS_TOKEN: 'APP_USR-test-credential'
};
const oldGift = {
  id: 'gift-a', name: 'Presente', list_id: listId, price: '100.00',
  payment_url: 'https://mpago.la/legacy', available: true, updated_at: '2026-12-16T12:00:00+00:00'
};
const checkout = 'https://www.mercadopago.com.br/checkout/v1/redirect?pref_id=123-abc';
let session, calls, claim, updateResponse, providerResponse;

const save = (overrides = {}, options = {}) => onRequestPost({
  env: options.env ?? env,
  request: new Request('https://wedding.invalid/api/admin/data', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: options.anonymous ? '' : 'admin_session=' + session },
    body: JSON.stringify({
      action: 'upsert-gift', isNew: false, id: oldGift.id, name: oldGift.name, listId,
      updatedAt: oldGift.updated_at, price: '140.35', paymentUrl: oldGift.payment_url, ...overrides
    })
  })
});

beforeEach(async () => {
  session = await createAdminSession(env);
  calls = [];
  claim = null;
  updateResponse = (body) => Response.json([body]);
  providerResponse = (body) => Response.json({ ...body, id: '123-abc', init_point: checkout });
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    const body = options.body ? JSON.parse(options.body) : null;
    const { method, headers } = options;
    calls.push({ url, method, body, headers });
    if (url.hostname === 'api.mercadopago.com') return providerResponse(body);
    if (url.pathname.endsWith('/gift_lists')) {
      return Response.json([{ id: listId, slug: 'casamento', status: 'published' }]);
    }
    if (url.pathname.endsWith('/gift_claims')) return Response.json(claim ? [claim] : []);
    if (method === 'PATCH') return updateResponse(body);
    return Response.json([oldGift]);
  };
});

test('creates a checkout at the exact price before publishing the price and link together', async () => {
  const response = await save();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUpdated, true);
  const provider = calls.at(-2);
  assert.equal(provider.url.href, 'https://api.mercadopago.com/checkout/preferences');
  assert.equal(provider.headers.Authorization, 'Bearer ' + env.MERCADO_PAGO_ACCESS_TOKEN);
  assert.deepEqual(provider.body.items, [{ id: 'gift-a', title: 'Presente', quantity: 1, currency_id: 'BRL', unit_price: 140.35 }]);
  const update = calls.at(-1);
  assert.equal(update.method, 'PATCH');
  assert.equal(update.url.searchParams.get('updated_at'), 'eq.' + oldGift.updated_at);
  assert.equal(update.body.price, 140.35);
  assert.equal(update.body.payment_url, checkout);
});

test('keeps the current price and link when Mercado Pago rejects the change or returns a different price', async () => {
  for (const reply of [
    () => new Response(null, { status: 503 }),
    (body) => Response.json({ ...body, items: [{ ...body.items[0], unit_price: 140 }], id: '123-abc', init_point: checkout })
  ]) {
    providerResponse = reply;
    assert.equal((await save()).status, 502);
    assert.equal(calls.some((call) => call.method === 'PATCH'), false);
  }
});

test('identifies credential rejection without returning the provider payload', async () => {
  providerResponse = () => Response.json({ error: 'invalid_access_token', message: 'provider-only detail' }, { status: 400 });
  const response = await save();
  assert.equal(response.status, 502);
  const result = await response.json();
  assert.match(result.error, /Access Token de produção/);
  assert.doesNotMatch(result.error, /provider-only detail/);
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);
});

test('distinguishes an unexpected checkout URL from an upstream timeout', async () => {
  providerResponse = (body) => Response.json({ ...body, id: '123-abc', init_point: 'https://unexpected.invalid/' });
  let response = await save();
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /link de checkout inesperado/);
  providerResponse = () => { throw new DOMException('network detail', 'TimeoutError'); };
  response = await save();
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /demorou para responder/);
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);
});

test('sends a single bearer prefix when the configured secret includes it', async () => {
  const response = await save({}, { env: { ...env, MERCADO_PAGO_ACCESS_TOKEN: 'Bearer ' + env.MERCADO_PAGO_ACCESS_TOKEN } });
  assert.equal(response.status, 200);
  const provider = calls.find((call) => call.url.hostname === 'api.mercadopago.com');
  assert.equal(provider.headers.Authorization, 'Bearer ' + env.MERCADO_PAGO_ACCESS_TOKEN);
});

test('blocks active reservations, stale saves, and unauthenticated updates', async () => {
  assert.equal((await save({}, { anonymous: true })).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await save({ updatedAt: '2026-12-16T11:00:00+00:00' })).status, 409);
  claim = { status: 'payment_reported' };
  assert.equal((await save()).status, 409);
  assert.equal(calls.some((call) => call.url.hostname === 'api.mercadopago.com'), false);
});

test('does not overwrite another save or a reservation created while the checkout was being prepared', async () => {
  updateResponse = () => Response.json([]);
  assert.equal((await save()).status, 409);
  updateResponse = () => Response.json({ code: 'P0001', message: 'GIFT_PRICE_CHANGE_BLOCKED' }, { status: 400 });
  const response = await save();
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /reserva ativa/);
});

test('allows metadata edits and unpublished drafts without a Mercado Pago call', async () => {
  const metadata = await save({ price: '100', description: 'Texto novo' });
  assert.equal(metadata.status, 200);
  assert.equal((await metadata.json()).gift.payment_url, oldGift.payment_url);
  const draft = await save({ available: false, paymentUrl: '' });
  assert.equal(draft.status, 200);
  assert.equal((await draft.json()).gift.payment_url, '');
  assert.equal(calls.some((call) => call.url.hostname === 'api.mercadopago.com'), false);
});

test('reports missing production credentials without saving a changed price', async () => {
  const response = await save({}, { env: { ...env, MERCADO_PAGO_ACCESS_TOKEN: '' } });
  assert.equal(response.status, 503);
  assert.equal(calls.some((call) => call.method === 'PATCH'), false);
});
