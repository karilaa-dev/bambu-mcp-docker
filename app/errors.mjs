// Only deliberate, actionable diagnostics cross the connector boundary.
export class UserError extends Error {}

export function describeError(error) {
  if (error instanceof UserError) return error.message;
  switch (error?.code) {
    case 'ENOENT': return 'File or directory not found. Check the path under /files.';
    case 'EACCES': case 'EPERM': return 'Permission denied. Check the container UID and volume permissions.';
    case 'ENOSPC': return 'Insufficient space on the server.';
    case 'EEXIST': return 'Destination already exists. Choose another path or request overwrite.';
    case 'ERR_TLS_CERT_ALTNAME_INVALID': return 'Printer certificate does not match the configured serial.';
    case 'CERT_HAS_EXPIRED': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY':
      return 'Could not verify the printer certificate. Check the printer, clock and CA bundle.';
    case 'ECONNREFUSED': case 'ETIMEDOUT': case 'ECONNRESET': case 'EHOSTUNREACH': case 'ENETUNREACH':
      return `Connection failed (${error.code}). Check network access and printer settings.`;
    case 530: return 'FTPS login rejected. Check the printer access code.';
    case 550: return 'FTPS denied the operation (550). Check the path, permissions and available storage.';
    case 500: case 502: case 504: return 'This printer does not support the requested FTPS operation.';
    default:
      if (Number.isInteger(error?.code) && error.code >= 400 && error.code <= 599) return `FTPS failed (${error.code}).`;
      return 'Operation failed. Check the printer connection and configuration.';
  }
}

// The status tree can include stream URLs with credentials and network keys.
export function publicReport(value) {
  return JSON.parse(JSON.stringify(value, (key, field) => {
    if (/^(?:access_?code|access_?token|refresh_?token|token|passwd|password|dev_access_code|auth_key|wifi_password|user_access_code)$/i.test(key)) return undefined;
    if (typeof field === 'string' && /^(?:https?|ftps?|rtsps?):\/\//i.test(field)) {
      const url = URL.parse(field);
      if (!url) return '[redacted URL]';
      return `${url.protocol}//${url.host}${url.pathname}`;
    }
    return field;
  }));
}
