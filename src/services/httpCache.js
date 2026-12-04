// ETag helpers for the JSON endpoints and static files.
//
// Cloudflare and nginx rewrite a strong ETag into a weak one (W/"…") whenever they re-compress a
// response, so the value a browser sends back never equals the one we generated. RFC 9110 says a
// weak comparison is the right one for revalidation here, so the W/ prefix and any list of
// candidates are ignored.

function etagMatches(header, etag) {
  const candidates = String(header || '')
    .split(',')
    .map((value) => opaque(value))
    .filter(Boolean);
  const target = opaque(etag);
  return Boolean(target) && candidates.includes(target);
}

function opaque(value) {
  return String(value ?? '').trim().replace(/^W\//i, '').trim();
}

module.exports = { etagMatches };
