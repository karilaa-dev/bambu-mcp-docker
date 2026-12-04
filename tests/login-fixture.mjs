// Loaded only into the login CLI in the network-isolated terminal test.
const token = 'test.' + Buffer.from('{"username":"u_fixture"}').toString('base64url') + '.test';
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  const body = JSON.parse(init.body || '{}');
  if (path.endsWith('/sendemail/code')) return Response.json({});
  if (path.endsWith('/user/login') && body.password === 'dummy-password') {
    return Response.json({ loginType: 'tfa', tfaKey: 'challenge' });
  }
  if (path.endsWith('/user/login') && body.code === '234567') return Response.json({ accessToken: token });
  if (path === '/api/sign-in/tfa' && body.tfaKey === 'challenge' && body.tfaCode === '123456') {
    return new Response(null, { headers: { 'Set-Cookie': 'token=' + token + ';' } });
  }
  if (path.endsWith('/user/bind')) return Response.json({ devices: [] });
  throw new Error('Unexpected mock login request');
};
