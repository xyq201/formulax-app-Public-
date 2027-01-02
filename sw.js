/*
 * FormulaX 离线缓存 Service Worker（v3）
 * 背景：GitHub Pages 对静态文件固定返回 Cache-Control: max-age=600，超过 10 分钟缓存过期就要整页重下，
 *       跨境访问 github.io 很慢。
 * 策略：
 *   - 页面导航（HTML）：有缓存直接返回（秒开），同时在后台做「更新校验」：
 *       先发 HEAD 用 ETag / Last-Modified 比对（未变就结束，几乎零流量）；
 *       发现变化才拉新 HTML 写入缓存，并通知页面（新版页面收到后自动刷新一次，30 秒内只自动刷一次防循环）。
 *     这样：重访永远秒开；页面更新后打开也能自动切到新版，不再出现“改了代码但手机上仍是旧版”。
 *   - assets/ 下的大库（ExcelJS / SheetJS / pdf.js）：缓存优先，命中后不再重复下载。
 *   - 从旧版 SW 升级激活后，会把已打开的旧页面自动重新导航一次（换成新策略 / 新页面）。
 *   - 其它同源请求不拦截。
 * 更新页面内容后若想强制清空旧缓存：把 CACHE 版本号 +1 即可。
 */
var CACHE = 'formulax-shell-v1';
var META = 'formulax-meta';

function notifyUpdated() {
  try {
    self.clients.matchAll({ type: 'window' }).then(function (list) {
      list.forEach(function (client) { client.postMessage({ type: 'fx-updated' }); });
    });
  } catch (e) {}
}

function offlinePage() {
  return new Response('当前处于离线状态，页面尚未缓存，请联网后重试。', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

// 后台检查页面是否有更新：HEAD/ETag 先判（极小流量），发现不同再 GET 新 HTML 更新缓存并通知页面
// 注意：不要读取传入的 hit 响应体（它已被 respondWith 返回给页面使用），比较文本时从缓存重新 match 一份。
function checkForUpdate(cache, req, hit, urlStr) {
  var etag = '', lm = '';
  try { etag = hit.headers.get('etag') || ''; lm = hit.headers.get('last-modified') || ''; } catch (e) {}
  return fetch(urlStr, { method: 'HEAD', cache: 'no-cache', credentials: 'same-origin' }).then(function (r) {
    if (r && r.ok) {
      var e2 = r.headers.get('etag') || '', l2 = r.headers.get('last-modified') || '';
      if ((etag && e2 && etag === e2) || (!etag && lm && l2 && lm === l2)) return; // 未变化
    }
    return fetch(urlStr, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
      if (!res || !res.ok) return;
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('text/html') === -1) return;
      var u;
      try { u = new URL(urlStr); } catch (e) { return; }
      var dirUrl = u.origin + u.pathname.replace(/[^/]*$/, '');
      return cache.match(req, { ignoreSearch: true }).then(function (h1) {
        return h1 || cache.match(dirUrl, { ignoreSearch: true });
      }).then(function (hOld) {
        if (!hOld) return;
        return hOld.text().then(function (oldText) {
          return res.clone().text().then(function (newText) {
            return cache.put(req.url, res.clone()).then(function () {

              if (oldText !== newText) {
                notifyUpdated();
                // 已打开的旧页面可能没有“自动刷新”逻辑（历史版本）：把页面重新导航到新缓存。
                // 导航进行中 clients.matchAll 可能为空，延迟重试几次直到找到页面。
                return (function navigateClients(attempt) {
                  var delays = [500, 1200, 2500];
                  return new Promise(function (resolve) {
                    setTimeout(function () {
                      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
                        if (!list.length) {
                          if (attempt < delays.length - 1) { navigateClients(attempt + 1).then(resolve); }
                          else resolve();
                          return;
                        }
                        list.forEach(function (client) {
                          try {
                            if (/^https?:/i.test(client.url) && typeof client.navigate === 'function') {
                              var p2 = client.navigate(client.url);
                                  if (p2 && p2.catch) p2.catch(function () {});
                            }
                          } catch (e) {}
                        });
                        resolve();
                      });
                    }, delays[attempt]);
                  });
                })(0);
              }
            });
          });
        });
      });
    });
  }).catch(function () { return null; });
}

self.addEventListener('install', function (event) {
  self.skipWaiting();
  var hadOld = false;
  try { hadOld = !!(self.registration && self.registration.active); } catch (e) {}
  event.waitUntil(
    Promise.all([
      // 预缓存页面地址（首次访问后再次打开即可命中缓存）
      caches.open(CACHE).then(function (cache) {
        return cache.add(new Request('./', { cache: 'reload' })).catch(function () {});
      }),
      // 记录是否从旧版 SW 升级而来（升级后把旧页面重新导航一次）
      caches.open(META).then(function (meta) {
        return meta.put('/__upgrade_from_old_sw', new Response(hadOld ? '1' : '0')).catch(function () {});
      })
    ])
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return (k === CACHE || k === META) ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
      .then(function () {
        return caches.open(META).then(function (meta) {
          return meta.match('/__upgrade_from_old_sw');
        }).then(function (r) { return r ? r.text() : '0'; }).then(function (flag) {
          if (flag !== '1') return;
          return self.clients.matchAll({ type: 'window' }).then(function (list) {
            list.forEach(function (client) {
              try {
                if (/^https?:/i.test(client.url) && typeof client.navigate === 'function') {
                  var p = client.navigate(client.url);
                  if (p && p.catch) p.catch(function () {});
                }
              } catch (e) {}
            });
          }).then(function () {
            return caches.open(META).then(function (meta) {
              return meta.put('/__upgrade_from_old_sw', new Response('0')).catch(function () {});
            });
          });
        });
      })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return;

  // 1. 页面导航：有缓存直接返回（秒开）+ 后台校验更新
  if (req.mode === 'navigate') {
    var dirUrl = url.origin + url.pathname.replace(/[^/]*$/, '');
    var cacheP = caches.open(CACHE);
    var hitP = cacheP.then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) {
        return hit || cache.match(dirUrl, { ignoreSearch: true });
      });
    });

    // 后台校验更新（不在响应路径上，不拖慢打开速度）
    event.waitUntil(hitP.then(function (hit) {
      if (!hit) return null;
      return cacheP.then(function (cache) { return checkForUpdate(cache, req, hit, req.url); });
    }).catch(function () {}));

    event.respondWith(hitP.then(function (hit) {
      if (hit) return hit;
      // 无缓存（首次访问）：走网络并写入缓存
      return fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          return cacheP.then(function (cache) {
            return cache.put(req.url, copy).catch(function () {}).then(function () { return res; });
          });
        }
        return res || offlinePage();
      }).catch(function () { return offlinePage(); });
    }));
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
