// Loaded only into the login CLI in the network-isolated terminal test.
const token = 'test.' + Buffer.from('{"username":"u_fixture"}').toString('base64url') + '.test';
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  const body = JSON.parse(init.body || '{}');
  if (path.endsWith('/sendemail/code')) return Response.json({});
  if (path.endsWith('/user/login') && body.password === 'dummy-password') {
    return Response.json({ loginType: 'tfa', tfaKey: 'challenge' });
  }
  if (path.endsWith('/user/login') && body.code === '234567') return Response.json({ accessToken: 'opaque-test-token' });
  if (path.endsWith('/my/preference')) return new Response('<html>denied</html>', { status: 403 });
  if (path.endsWith('/my/profile') && init.headers.Authorization === 'Bearer opaque-test-token') {
    if (process.env.TEST_PROFILE_DENIED) return new Response(null, { status: 403 });
    return Response.json({ uid: 12345 });
  }
  if (path === '/api/sign-in/tfa' && body.tfaKey === 'challenge' && body.tfaCode === '123456') {
    return new Response(null, { headers: { 'Set-Cookie': 'token=' + token + ';' } });
  }
  if (path.endsWith('/user/bind')) {
    if (process.env.TEST_DISCOVERY_DENIED) return new Response('<html>blocked</html>', { status: 403 });
    return Response.json({ devices: [] });
  }
  throw new Error('Unexpected mock login request');
};
