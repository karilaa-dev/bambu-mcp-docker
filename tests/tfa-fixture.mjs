import assert from 'node:assert/strict';

export function tfaResponse(path, init, key, token, status = 200) {
  if (path === '/api/csrf') {
    assert.equal(init.method ?? 'GET', 'GET');
    return new Response(null, { status: 204, headers: { 'Set-Cookie': 'bbl_csrf_token=fixture-nonce; Path=/; HttpOnly' } });
  }
  assert.equal(path, '/api/sign-in/tfa');
  assert.equal(init.method, 'POST');
  assert.deepEqual(JSON.parse(init.body), { tfaKey: key, tfaCode: '123456' });
  const headers = new Headers(init.headers);
  assert.equal(headers.get('X-BBL-CSRF-TOKEN'), 'fixture-nonce');
  assert.equal(headers.get('Cookie'), 'bbl_csrf_token=fixture-nonce');
  return new Response(null, { status, headers: [
    ['Set-Cookie', 'bbl_csrf_token=fixture-nonce; Path=/; HttpOnly'],
    ['Set-Cookie', 'token=' + token + '; Path=/; HttpOnly'],
  ] });
}
