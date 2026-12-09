// No cookie-parser here — Tylix's HTTP layer is hand-rolled on top of
// node:http, so cookies need to be parsed off the raw `Cookie` header
// the same way parseQuery.js handles the URL's query string.
//
// A value that isn't valid percent-encoding ("%E0%A4%A") is kept as sent,
// as @tylix/auth's cookie reader does: anyone can plant a cookie on a
// sibling subdomain, and one bad value must not make every route answer
// 400.
function decode(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function parseCookies(req) {
    const header = req.headers?.cookie;
    if (!header) return {};

    const cookies = {};
    for (const pair of header.split(";")) {
        const separatorIndex = pair.indexOf("=");
        if (separatorIndex === -1) continue;

        const key = pair.slice(0, separatorIndex).trim();
        const value = pair.slice(separatorIndex + 1).trim();
        if (!key) continue;

        cookies[key] = decode(value);
    }

    return cookies;
}
