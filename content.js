window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || !event.data.__driveVideoExt) return;
    try {
        chrome.runtime.sendMessage({
            type: 'capturedResponseFromContent',
            url: event.data.url,
            body: event.data.body
        }, () => { void chrome.runtime.lastError; });
    } catch (e) {}
});
