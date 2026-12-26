// Revalidate the app shell on launch. Never cache maps, API responses or notes.
const scope = self.registration.scope;
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(scope)) return;
  const navigation = request.mode === 'navigate';
  if (!navigation && !['script', 'style'].includes(request.destination)) return;
  event.respondWith(fetch(request, {cache: 'no-cache'}).catch(error => {
    if (!navigation) throw error;
    return new Response(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Foodie Map</title>
      <body style="font:16px system-ui;padding:12vh 8vw;background:#f7f7f5;color:#231f1c">
      <h1>Foodie Map</h1><p>地圖需要網路連線。連線恢復後，請重試。</p>
      <button style="padding:12px 24px;font:inherit" onclick="location.reload()">重試</button></body></html>`,
      {headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
  }));
});
