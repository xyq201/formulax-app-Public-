/*
 * FormulaX 离线缓存 Service Worker（v1）
 * 背景：GitHub Pages 对静态文件固定返回 Cache-Control: max-age=600，
 *       超过 10 分钟缓存过期，整个页面又要重新下载，跨境访问 github.io 很慢。
 * 策略：
 *   - 页面导航（HTML）：先返回本地缓存（秒开），同时后台拉取新版本并更新缓存；
 *     若发现内容有更新，会给当前页面发消息，页面弹出「点击刷新」提示条。
 *   - assets/ 下的大库（ExcelJS / SheetJS / pdf.js）：缓存优先，命中后不再重复下载。
 *   - 其它同源请求不拦截，走浏览器默认逻辑。
 * 更新页面内容后若想强制清空旧缓存：把 CACHE 版本号 +1 即可。
 */
var CACHE = 'formulax-shell-v1';

function notifyUpdated() {
  try {
    self.clients.matchAll({ type: 'window' }).then(function (list) {
      list.forEach(function (client) { client.postMessage({ type: 'fx-updated' }); });
    });
  } catch (e) {}
}

self.addEventListener('install', function (event) {
  self.skipWaiting();
  // 预缓存页面地址（首次访问后再次打开即可命中缓存）
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.add(new Request('./', { cache: 'reload' })).catch(function () {});
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE ? null : caches.delete(k);
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  // 1. 页面导航：缓存优先 + 后台更新（Stale-While-Revalidate）
  if (req.mode === 'navigate') {
    var dirUrl = url.origin + url.pathname.replace(/[^/]*$/, '');

    var refresh = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
      if (!res || !res.ok) return res;
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('text/html') === -1) return res;
      return caches.open(CACHE).then(function (cache) {
        return cache.match(req, { ignoreSearch: true }).then(function (old) {
          if (!old) {
            return cache.put(req.url, res.clone()).then(function () { return res; });
          }
          return old.text().then(function (oldText) {
            return res.clone().text().then(function (newText) {
              var changed = oldText !== newText;
              return cache.put(req.url, res.clone()).then(function () {
                if (changed) notifyUpdated();
                return res;
              });
            });
          }).catch(function () {
            return cache.put(req.url, res.clone()).then(function () { return res; });
          });
        });
      });
    }).catch(function () { return null; });

    event.waitUntil(refresh.catch(function () {}));

    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          // 同一页面的两种地址（/repo/ 与 /repo/index.html）互为等价，尝试命中目录地址
          return cache.match(dirUrl, { ignoreSearch: true }).then(function (hit2) {
            if (hit2) return hit2;
            return refresh.then(function (res) {
              return res || new Response('当前处于离线状态，页面尚未缓存，请联网后重试。', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
              });
            });
          });
        });
      })
    );
    return;
  }

  // 2. 大库资源：缓存优先（这些库文件内容稳定，命中后不再走网络）
  if (/\/assets\//.test(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(function (cache) {
        return cache.match(req, { ignoreSearch: true }).then(function (hit) {
          if (hit) return hit;
          return fetch(req).then(function (res) {
            if (res && res.ok) {
              var copy = res.clone();
              cache.put(req, copy);
            }
            return res;
          }).catch(function () {
            return new Response('组件加载失败：当前网络不可用，请联网后重试。', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
          });
        });
      })
    );
    return;
  }

  // 3. 其它同源资源：不拦截
});
