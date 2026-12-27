// Read-only proxy for public Nosana API endpoints (api.nosana.com does not send CORS headers).
const ALLOWED = [/^markets\/?$/, /^markets\/prices$/, /^markets\/price$/, /^jobs\/[1-9A-HJ-NP-Za-km-z]{32,44}$/, /^jobs\/stats$/, /^jobs\/?$/, /^templates\/summary$/];

export const onRequestGet = async ({ params }: { params: { path?: string | string[] } }) => {
  const parts = Array.isArray(params.path) ? params.path : params.path ? [params.path] : [];
  const path = parts.join("/");
  if (!ALLOWED.some((re) => re.test(path))) {
    return new Response(JSON.stringify({ error: "path not allowed" }), { status: 404, headers: { "content-type": "application/json" } });
  }
  const upstream = await fetch("https://api.nosana.com/" + path, { headers: { accept: "application/json" } });
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=15", "access-control-allow-origin": "*" },
  });
};
