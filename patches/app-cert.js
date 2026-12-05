// Used by the upstream sign_message tool.
export function getAppCert() {
  const privateKey = process.env.BAMBU_APP_PRIVATE_KEY;
  const cert = process.env.BAMBU_APP_CERTIFICATE;
  if (!privateKey || !cert) throw new Error('Configure BAMBU_APP_PRIVATE_KEY and BAMBU_APP_CERTIFICATE with your own PEM credentials.');
  return { privateKey, cert };
}
