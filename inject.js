(() => {
    if (window.__driveVideoHookInstalled) return;
    window.__driveVideoHookInstalled = true;

    const shouldCapture = (url) => {
        if (!url || typeof url !== 'string') return false;
        return url.startsWith('https://workspacevideo-pa.clients6.google.com') ||
               (url.includes('drive.google.com/') && url.includes('/get_video_info'));
    };

    const emit = (url, body) => {
        if (!body) return;
        try {
            window.postMessage({
                __driveVideoExt: true,
                url: url,
                body: body
            }, '*');
        } catch (e) {}
    };

    const origFetch = window.fetch;
    if (typeof origFetch === 'function') {
        window.fetch = async function (...args) {
            const reqUrl = (typeof args[0] === 'string')
                ? args[0]
                : (args[0] && args[0].url) ? args[0].url : '';
            const res = await origFetch.apply(this, args);
            try {
                if (shouldCapture(reqUrl) || shouldCapture(res.url)) {
                    const targetUrl = shouldCapture(res.url) ? res.url : reqUrl;
                    res.clone().text().then((text) => emit(targetUrl, text)).catch(() => {});
                }
            } catch (e) {}
            return res;
        };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__driveVideoUrl = typeof url === 'string' ? url : String(url || '');
        return origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener('load', function () {
            try {
                const targetUrl = this.responseURL || this.__driveVideoUrl || '';
                if (shouldCapture(targetUrl)) {
                    if (this.responseType === '' || this.responseType === 'text') {
                        emit(targetUrl, this.responseText);
                    }
                }
            } catch (e) {}
        });
        return origSend.apply(this, args);
    };
})();
