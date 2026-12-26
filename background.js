let capturedRequests = {};
let pollingTimers = {};
let autoPopupCount = {};
let extensionEnabled = false;
let downloadProgress = {};
const pendingTabs = new Set();
const attachedTabs = new Set();
const attachingTabs = new Set();
const pendingNetworkRequests = new Map();
const captureDiagnostics = {};

function setTabDiagnostic(tabId, msg) {
    if (typeof tabId === 'number') {
        captureDiagnostics[tabId] = msg;
    }
}

const MAX_CONCURRENT_DOWNLOADS = 3;

const STORAGE_KEY_REQUESTS = 'capturedRequests';
const STORAGE_KEY_PROGRESS = 'downloadProgress';

function sanitizeFilename(raw) {
    let t = (raw || 'video')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .replace(/^[\s.]+|[\s.]+$/g, '')
        .replace(/\.mp4$/i, '');
    if (!t) t = 'video';
    if (t.length > 200) t = t.substring(0, 200);
    return t + '.mp4';
}

function countActiveDownloads() {
    let count = 0;
    for (const rid in downloadProgress) {
        const st = downloadProgress[rid] && downloadProgress[rid].status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            count++;
        }
    }
    return count;
}

function persistState() {
    try {
        chrome.storage.local.set({
            [STORAGE_KEY_REQUESTS]: capturedRequests,
            [STORAGE_KEY_PROGRESS]: downloadProgress
        });
    } catch (e) {}
}

function loadPersistedState(callback) {
    chrome.storage.local.get([STORAGE_KEY_REQUESTS, STORAGE_KEY_PROGRESS], (result) => {
        if (result[STORAGE_KEY_REQUESTS]) {
            capturedRequests = result[STORAGE_KEY_REQUESTS];
        }
        if (result[STORAGE_KEY_PROGRESS]) {
            const now = Date.now();
            Object.keys(result[STORAGE_KEY_PROGRESS]).forEach(rid => {
                const p = result[STORAGE_KEY_PROGRESS][rid];
                if (p && (p.status === 'starting' || p.status === 'downloading' || p.status === 'paused')) {
                    if (p.lastUpdated && (now - p.lastUpdated) < 24 * 60 * 60 * 1000) {
                        p.status = 'interrupted';
                        p.error = 'Service worker restarted during download. Click Retry to restart.';
                    }
                }
                downloadProgress[rid] = p;
            });
        }

        dedupePersistedRequests();

        if (callback) callback();
    });
}

function dedupePersistedRequests() {
    const seen = {};
    const toDelete = [];
    for (const rid in capturedRequests) {
        const req = capturedRequests[rid];
        if (!req.videoTitle || !req.lastItagUrl) continue;
        const key = req.videoTitle + '||' + req.lastItagUrl;
        if (seen[key]) {
            const keepRid = seen[key];
            const keepProgress = downloadProgress[keepRid];
            const dropProgress = downloadProgress[rid];
            const keepActive = keepProgress && (
                keepProgress.status === 'starting' ||
                keepProgress.status === 'downloading' ||
                keepProgress.status === 'paused' ||
                keepProgress.status === 'completed'
            );
            if (keepActive) {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            } else if (dropProgress && !keepProgress) {
                downloadProgress[keepRid] = dropProgress;
                delete downloadProgress[rid];
                toDelete.push(rid);
            } else {
                toDelete.push(rid);
                if (dropProgress) delete downloadProgress[rid];
            }
        } else {
            seen[key] = rid;
        }
    }
    toDelete.forEach(rid => delete capturedRequests[rid]);
    if (toDelete.length > 0) {
        persistState();
    }
}

const initPromise = new Promise((resolve) => {
    chrome.storage.local.get(['extensionEnabled'], (result) => {
        extensionEnabled = result.extensionEnabled || false;
        loadPersistedState(() => {
            resolve();
            if (extensionEnabled) {
                chrome.tabs.query({ url: 'https://drive.google.com/*' }, (tabs) => {
                    if (chrome.runtime.lastError || !tabs) return;
                    tabs.forEach((t) => {
                        if (typeof t.id === 'number') {
                            startAutoCaptureForTab(t.id, false);
                        }
                    });
                });
            }
        });
    });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "setEnabled") {
        extensionEnabled = message.enabled;
        chrome.storage.local.set({ extensionEnabled: extensionEnabled });

        if (message.enabled) {
            chrome.tabs.get(message.tabId, (tab) => {
                if (chrome.runtime.lastError || !tab) {
                    sendResponse({ success: false });
                    return;
                }
                if (tab.url && tab.url.includes("drive.google.com")) {
                    pendingTabs.add(message.tabId);
                    startAutoCaptureForTab(message.tabId, false, () => {
                        sendResponse({ success: true, isDriveTab: true });
                    });
                } else {
                    sendResponse({ success: true, isDriveTab: false });
                }
            });
            return true;
        } else {
            autoPopupCount = {};
            pendingTabs.clear();
            Object.keys(pollingTimers).forEach(tabId => {
                cleanupTabDebugger(Number(tabId));
            });
            sendResponse({ success: true });
        }
        return true;
    }

    if (message.type === "getRequests") {
        sendResponse({ requests: capturedRequests });
        return;
    }

    if (message.type === "getProgress") {
        sendResponse({ progress: downloadProgress });
        return;
    }

    if (message.type === "getDebugInfo") {
        const tid = message.tabId;
        sendResponse({
            enabled: extensionEnabled,
            attached: typeof tid === 'number' ? attachedTabs.has(tid) : false,
            diagnostic: typeof tid === 'number' ? (captureDiagnostics[tid] || '') : ''
        });
        return;
    }

    if (message.type === "selectQuality") {
        const req = capturedRequests[message.requestId];
        if (req && message.url) {
            req.lastItagUrl = message.url;
            if (message.quality !== undefined) req.quality = message.quality;
            persistState();
            sendResponse({ success: true });
        } else {
            sendResponse({ success: false });
        }
        return;
    }

    if (message.type === "capturedResponseFromContent") {
        const tabId = sender && sender.tab && sender.tab.id;
        if (typeof tabId !== 'number' || !message.body || !message.url) return;
        initPromise.then(() => {
            if (!extensionEnabled && !pendingTabs.has(tabId)) return;
            const requestId = 'cs_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
            const sourceType = message.url.includes('/get_video_info') ? 'get_video_info' : 'workspace';
            capturedRequests[requestId] = {
                url: message.url,
                method: 'GET',
                timestamp: Date.now() / 1000,
                tabId: tabId,
                capturedAt: Date.now(),
                sourceType: sourceType
            };
            processCapturedResponseBody(requestId, tabId, message.body, sourceType);
        });
        return;
    }

    if (message.type === "startDownload") {
        const requestId = message.requestId;
        const req = capturedRequests[requestId];
        if (!req || !req.lastItagUrl) {
            sendResponse({ success: false, error: 'No URL captured for this request.' });
            return;
        }

        const existing = downloadProgress[requestId];
        if (existing && (existing.status === 'starting' || existing.status === 'downloading' || existing.status === 'paused')) {
            sendResponse({ success: false, error: 'Download already in progress.' });
            return;
        }

        const activeCount = countActiveDownloads();
        if (activeCount >= MAX_CONCURRENT_DOWNLOADS) {
            sendResponse({
                success: false,
                error: 'Maximum ' + MAX_CONCURRENT_DOWNLOADS + ' concurrent downloads. Please wait for one to finish.',
                limitReached: true
            });
            return;
        }

        const launchInTab = (targetTabId) => {
            req.tabId = targetTabId;
            downloadProgress[requestId] = {
                status: 'starting',
                completed: 0,
                total: 0,
                percent: 0,
                error: null,
                title: req.videoTitle,
                quality: req.quality || '',
                lastUpdated: Date.now()
            };
            persistState();

            chrome.scripting.executeScript({
                target: { tabId: targetTabId },
                func: chunkedDownloadFn,
                args: [req.lastItagUrl, req.videoTitle, requestId]
            }).catch(err => {
                const p = downloadProgress[requestId] || {};
                p.status = 'error';
                p.error = (err && err.message) ? err.message : String(err);
                p.lastUpdated = Date.now();
                downloadProgress[requestId] = p;
                persistState();
            });

            sendResponse({ success: true });
        };

        const fallbackToAnyDriveTab = () => {
            chrome.tabs.query({ url: 'https://drive.google.com/*' }, (tabs) => {
                if (chrome.runtime.lastError || !tabs || tabs.length === 0) {
                    sendResponse({
                        success: false,
                        error: 'Drive tab was closed. Open a Google Drive tab and try again.'
                    });
                    return;
                }
                const activeDriveTab = tabs.find(t => t.active) || tabs[0];
                launchInTab(activeDriveTab.id);
            });
        };

        if (typeof req.tabId === 'number') {
            chrome.tabs.get(req.tabId, (tab) => {
                if (!chrome.runtime.lastError && tab && tab.url && tab.url.startsWith('https://drive.google.com/')) {
                    launchInTab(tab.id);
                } else {
                    fallbackToAnyDriveTab();
                }
            });
        } else {
            fallbackToAnyDriveTab();
        }
        return true;
    }

    if (message.type === "startDirectDownload") {
        const requestId = message.requestId;
        const req = capturedRequests[requestId];
        if (!req || !req.lastItagUrl) {
            sendResponse({ success: false, error: 'No URL captured for this request.' });
            return;
        }

        const filename = sanitizeFilename(req.videoTitle);
        try {
            chrome.downloads.download({
                url: req.lastItagUrl,
                filename: filename,
                saveAs: false
            }, (downloadId) => {
                if (chrome.runtime.lastError || !downloadId) {
                    const errMsg = chrome.runtime.lastError
                        ? chrome.runtime.lastError.message
                        : 'Could not start browser/IDM download.';
                    sendResponse({ success: false, error: errMsg });
                    return;
                }
                sendResponse({ success: true, downloadId: downloadId });
            });
        } catch (err) {
            sendResponse({
                success: false,
                error: (err && err.message) ? err.message : String(err)
            });
        }
        return true;
    }

    if (message.type === 'pauseDownload' ||
        message.type === 'resumeDownload' ||
        message.type === 'cancelDownload') {

        const rid = message.requestId;
        const req = capturedRequests[rid];

        if (downloadProgress[rid]) {
            if (message.type === 'pauseDownload') {
                downloadProgress[rid].status = 'paused';
            } else if (message.type === 'resumeDownload') {
                downloadProgress[rid].status = 'downloading';
            } else if (message.type === 'cancelDownload') {
                downloadProgress[rid].status = 'cancelled';
            }
            downloadProgress[rid].lastUpdated = Date.now();
            persistState();
        }

        if (req && req.tabId) {
            try {
                chrome.tabs.sendMessage(req.tabId, {
                    type: message.type,
                    requestId: rid
                }, () => { void chrome.runtime.lastError; });
            } catch (e) {}
        }
        sendResponse({ success: true });
        return;
    }

    if (message.type === "clearHistory") {
        const activeRequestIds = new Set();
        Object.keys(downloadProgress).forEach(rid => {
            const st = downloadProgress[rid] && downloadProgress[rid].status;
            if (st === 'starting' || st === 'downloading' || st === 'paused') {
                activeRequestIds.add(rid);
            } else {
                delete downloadProgress[rid];
            }
        });

        Object.keys(capturedRequests).forEach(rid => {
            if (!activeRequestIds.has(rid)) {
                delete capturedRequests[rid];
            }
        });

        persistState();
        sendResponse({ success: true });
        return;
    }

    if (message.type === "downloadProgressUpdate") {
        const rid = message.requestId;
        if (!downloadProgress[rid]) {
            downloadProgress[rid] = { status: 'starting', completed: 0, total: 0, percent: 0, error: null };
        }
        if (message.status)  downloadProgress[rid].status    = message.status;
        if (typeof message.completed === 'number') downloadProgress[rid].completed = message.completed;
        if (typeof message.total     === 'number') downloadProgress[rid].total     = message.total;
        if (typeof message.percent   === 'number') downloadProgress[rid].percent   = message.percent;
        if (message.error !== undefined)            downloadProgress[rid].error     = message.error;
        downloadProgress[rid].lastUpdated = Date.now();
        persistState();
        return;
    }

    if (message.type === "showPopup") {
        safeOpenPopup();
        return;
    }
});

function safeOpenPopup() {
    try {
        const result = chrome.action.openPopup();
        if (result && typeof result.then === 'function') {
            result.catch(() => {});
        } else if (typeof result === 'undefined') {
            try {
                chrome.action.openPopup(() => {
                    void chrome.runtime.lastError;
                });
            } catch (e) {}
        }
    } catch (e) {}
}

function cleanupTabDebugger(tabId) {
    if (pollingTimers[tabId]) {
        clearInterval(pollingTimers[tabId]);
        delete pollingTimers[tabId];
    }
    const debuggee = { tabId: tabId };
    chrome.debugger.detach(debuggee, () => {
        if (chrome.runtime.lastError) return;
    });
    pendingTabs.delete(tabId);
    attachedTabs.delete(tabId);
}

function cleanupTabResources(tabId) {
    cleanupTabDebugger(tabId);
    const closedTabRequestIds = new Set();
    Object.keys(capturedRequests).forEach(requestId => {
        if (capturedRequests[requestId].tabId === tabId) {
            closedTabRequestIds.add(requestId);
            delete capturedRequests[requestId];
        }
    });
    Object.keys(downloadProgress).forEach(rid => {
        if (!closedTabRequestIds.has(rid)) return;
        const p = downloadProgress[rid];
        const st = p && p.status;
        if (st === 'starting' || st === 'downloading' || st === 'paused') {
            p.status = 'interrupted';
            p.error = 'Tab was closed during download. Click Retry to restart.';
            p.lastUpdated = Date.now();
        }
    });
    delete autoPopupCount[tabId];
    persistState();
}

function safeOpenPopupForTab(tabId) {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError || !tabs || !tabs[0]) return;
        const activeTab = tabs[0];
        if (activeTab.id === tabId && activeTab.url && activeTab.url.startsWith('https://drive.google.com/')) {
            safeOpenPopup();
        }
    });
}

function startAutoCaptureForTab(tabId, forceReattach, onReady) {
    attachedTabs.add(tabId);
    setTabDiagnostic(tabId, 'Listening via page hook...');
    if (onReady) onReady();
}

chrome.debugger.onDetach.addListener((source, reason) => {
    const tabId = source && source.tabId;
    if (typeof tabId === 'number') {
        if (pollingTimers[tabId]) {
            clearInterval(pollingTimers[tabId]);
            delete pollingTimers[tabId];
        }
        attachedTabs.delete(tabId);
        setTabDiagnostic(tabId, 'Debugger detached (' + (reason || 'unknown') + '). Click Reload.');
    }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    const url = changeInfo.url || (tab && tab.url) || '';
    if (url.startsWith("https://drive.google.com/")) {
        initPromise.then(() => {
            if (extensionEnabled || pendingTabs.has(tabId)) {
                if (!attachedTabs.has(tabId) || !pollingTimers[tabId]) {
                    startAutoCaptureForTab(tabId, false);
                }
                if (changeInfo.status === "complete") {
                    pendingTabs.delete(tabId);
                }
            }
        });
    } else if (changeInfo.url && !changeInfo.url.startsWith("https://drive.google.com/")) {
        if (pollingTimers[tabId] || attachedTabs.has(tabId)) {
            cleanupTabDebugger(tabId);
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    cleanupTabResources(tabId);
});

function findDuplicateRequest(videoTitle, lastItagUrl, excludeRequestId) {
    if (!videoTitle || !lastItagUrl) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle && req.lastItagUrl === lastItagUrl) {
            return rid;
        }
    }
    return null;
}

function findDuplicateByTitle(videoTitle, excludeRequestId) {
    if (!videoTitle) return null;
    for (const rid in capturedRequests) {
        if (rid === excludeRequestId) continue;
        const req = capturedRequests[rid];
        if (req.videoTitle === videoTitle) {
            return rid;
        }
    }
    return null;
}

function decodeDebuggerBody(body, base64Encoded) {
    if (!base64Encoded) return body;
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
}

function processCapturedResponseBody(requestId, tabId, decodedBody, sourceType) {
    if (!capturedRequests[requestId]) return;
    capturedRequests[requestId].responseBody = decodedBody;
    capturedRequests[requestId].base64Encoded = false;

    let newTitle = null;
    let newUrl = null;
    let newQuality = null;
    let newBitrate = null;
    let availableQualities = [];

    const extractQualityLabel = (meta) => {
        const m = meta || {};
        const mimeType = m.mimeType || '';
        if (mimeType.startsWith('audio/')) return 'AUDIO';
        if (m.height) return m.height + 'p';
        if (m.width) return m.width + 'p';
        return '';
    };

    if (sourceType === 'get_video_info') {
        try {
            const infoParams = new URLSearchParams(decodedBody);
            newTitle = infoParams.get('title') || null;
            const streamMap = infoParams.get('fmt_stream_map') || infoParams.get('url_encoded_fmt_stream_map') || '';
            const entries = streamMap.split(',');
            for (const entry of entries) {
                if (entry.includes('|')) {
                    const parts = entry.split('|');
                    const itag = parts[0];
                    const streamUrl = parts.slice(1).join('|');
                    if (streamUrl && streamUrl.startsWith('http')) {
                        const qMap = { '18': '360p', '59': '480p', '22': '720p', '37': '1080p' };
                        const qLabel = qMap[itag] || ('itag ' + itag);
                        availableQualities.push({ quality: qLabel, url: streamUrl, bitrate: 0 });
                    }
                }
            }
            if (availableQualities.length > 0) {
                const chosen = availableQualities[availableQualities.length - 1];
                newUrl = chosen.url;
                newQuality = chosen.quality;
            }
        } catch (e) {}
    } else {
        try {
            const data = JSON.parse(decodedBody);
            const fsd = data.mediaStreamingData && data.mediaStreamingData.formatStreamingData;
            let list = (fsd && fsd.progressiveTranscodes && fsd.progressiveTranscodes.length > 0)
                ? fsd.progressiveTranscodes
                : null;
            if (!list && fsd && fsd.adaptiveTranscodes && fsd.adaptiveTranscodes.length > 0) {
                const mp4Video = fsd.adaptiveTranscodes.filter(t => {
                    const mt = (t.transcodeMetadata && t.transcodeMetadata.mimeType) || '';
                    return mt.startsWith('video/mp4');
                });
                list = mp4Video.length > 0 ? mp4Video : fsd.adaptiveTranscodes;
            }
            if (list && list.length > 0) {
                const seenQ = new Set();
                list.forEach((t, idx) => {
                    if (!t || !t.url) return;
                    const meta = t.transcodeMetadata || {};
                    const qLabel = extractQualityLabel(meta) || ('Option ' + (idx + 1));
                    if (!seenQ.has(qLabel)) {
                        seenQ.add(qLabel);
                        availableQualities.push({
                            quality: qLabel,
                            url: t.url,
                            bitrate: meta.maxContainerBitrate || 0
                        });
                    }
                });
                const chosen = list[list.length - 1];
                if (chosen && chosen.url) {
                    newUrl = chosen.url;
                    const meta = chosen.transcodeMetadata || {};
                    newQuality = extractQualityLabel(meta);
                    if (meta.maxContainerBitrate) {
                        newBitrate = meta.maxContainerBitrate;
                    }
                }
            }
            if (data.mediaMetadata && data.mediaMetadata.title) {
                newTitle = data.mediaMetadata.title;
            }
            if (!newUrl) {
                setTabDiagnostic(tabId, 'API responded without transcodes (may be DRM/restricted or still processing).');
            }
        } catch (e) {
            setTabDiagnostic(tabId, 'Failed to parse video metadata JSON.');
        }
    }

    const finalizeCaptured = (resolvedTitle) => {
        newTitle = resolvedTitle;
        if (newTitle && newUrl) {
            const dupId = findDuplicateRequest(newTitle, newUrl, requestId);
            if (dupId) {
                const oldReq = capturedRequests[dupId];
                if (oldReq) {
                    oldReq.lastItagUrl = newUrl;
                    if (newQuality !== null) oldReq.quality = newQuality;
                    if (newBitrate) oldReq.bitrate = newBitrate;
                    oldReq.videoTitle = newTitle;
                    oldReq.tabId = tabId;
                }
                delete capturedRequests[requestId];
                if (downloadProgress[requestId]) {
                    if (!downloadProgress[dupId]) {
                        downloadProgress[dupId] = downloadProgress[requestId];
                        downloadProgress[dupId].title = newTitle;
                    } else {
                        const existingStatus = downloadProgress[dupId].status;
                        const incomingStatus = downloadProgress[requestId].status;
                        if (existingStatus === 'completed' && incomingStatus !== 'completed') {
                        } else if (existingStatus !== 'starting' && existingStatus !== 'downloading' && existingStatus !== 'paused') {
                            downloadProgress[dupId] = Object.assign(
                                {},
                                downloadProgress[dupId],
                                downloadProgress[requestId],
                                { title: newTitle }
                            );
                        }
                    }
                    delete downloadProgress[requestId];
                }
                persistState();
                return;
            }

            const dupTitleId = findDuplicateByTitle(newTitle, requestId);
            if (dupTitleId) {
                const existingProgress = downloadProgress[dupTitleId];
                const keepDupProgress = existingProgress && (
                    existingProgress.status === 'starting' ||
                    existingProgress.status === 'downloading' ||
                    existingProgress.status === 'paused' ||
                    existingProgress.status === 'completed'
                );

                if (keepDupProgress) {
                    const oldReq = capturedRequests[dupTitleId];
                    if (oldReq) {
                        oldReq.lastItagUrl = newUrl;
                        if (newQuality !== null) oldReq.quality = newQuality;
                        if (newBitrate) oldReq.bitrate = newBitrate;
                        oldReq.videoTitle = newTitle;
                        oldReq.tabId = tabId;
                    }
                    delete capturedRequests[requestId];
                    persistState();
                    return;
                }

                delete capturedRequests[dupTitleId];
                if (downloadProgress[dupTitleId] && !downloadProgress[requestId]) {
                    downloadProgress[requestId] = downloadProgress[dupTitleId];
                    downloadProgress[requestId].title = newTitle;
                    delete downloadProgress[dupTitleId];
                } else if (downloadProgress[dupTitleId]) {
                    delete downloadProgress[dupTitleId];
                }
            }
        }

        if (newUrl) capturedRequests[requestId].lastItagUrl = newUrl;
        if (newQuality !== null) capturedRequests[requestId].quality = newQuality;
        if (newBitrate) capturedRequests[requestId].bitrate = newBitrate;
        if (availableQualities.length > 0) capturedRequests[requestId].qualities = availableQualities;
        if (newTitle) capturedRequests[requestId].videoTitle = newTitle;

        if (newUrl && newTitle) {
            setTabDiagnostic(tabId, 'Video captured.');
            let validCount = 0;
            for (const rid in capturedRequests) {
                const r = capturedRequests[rid];
                if (r.tabId === tabId && r.lastItagUrl && r.videoTitle) {
                    validCount++;
                }
            }
            if (!autoPopupCount[tabId]) autoPopupCount[tabId] = 0;
            if (validCount > autoPopupCount[tabId]) {
                autoPopupCount[tabId] = validCount;
                safeOpenPopupForTab(tabId);
            }
        }
        persistState();
    };

    if (newUrl && !newTitle) {
        chrome.tabs.get(tabId, (tab) => {
            let fallbackTitle = 'Drive Video';
            if (!chrome.runtime.lastError && tab && tab.title) {
                fallbackTitle = tab.title.replace(/\s*-\s*Google Drive\s*$/i, '').trim() || 'Drive Video';
            }
            finalizeCaptured(fallbackTitle);
        });
    } else {
        finalizeCaptured(newTitle);
    }
}

chrome.debugger.onEvent.addListener((debuggeeId, method, params) => {
    const tabId = debuggeeId.tabId;
    initPromise.then(() => {
        if (!extensionEnabled && !pendingTabs.has(tabId)) return;
        attachedTabs.add(tabId);

        if (method === "Network.requestWillBeSent") {
            const reqUrl = params.request.url || '';
            const isWorkspaceApi = reqUrl.startsWith("https://workspacevideo-pa.clients6.google.com");
            const isGetVideoInfo = reqUrl.includes("drive.google.com/") && reqUrl.includes("/get_video_info");
            const isVideoPlayback = reqUrl.includes(".googlevideo.com/videoplayback");

            if (isWorkspaceApi || isGetVideoInfo) {
                const requestId = params.requestId;
                capturedRequests[requestId] = {
                    url: reqUrl,
                    method: params.request.method,
                    timestamp: params.timestamp,
                    tabId: tabId,
                    capturedAt: Date.now(),
                    sourceType: isWorkspaceApi ? 'workspace' : 'get_video_info'
                };
                pendingNetworkRequests.set(requestId, tabId);
                setTabDiagnostic(tabId, 'Detected video metadata request...');
                persistState();
            } else if (isVideoPlayback && params.request.method === 'GET') {
                try {
                    const u = new URL(reqUrl);
                    const itag = u.searchParams.get('itag') || '';
                    const mime = u.searchParams.get('mime') || '';
                    const isProgressiveItag = ['18', '22', '37', '59'].includes(itag);
                    if (isProgressiveItag || (mime.startsWith('video/mp4') && !u.searchParams.has('range'))) {
                        const cleanUrl = reqUrl;
                        const requestId = 'vp_' + params.requestId;
                        const qualityMap = { '18': '360p', '59': '480p', '22': '720p', '37': '1080p' };
                        chrome.tabs.get(tabId, (tab) => {
                            let tabTitle = 'Drive Video';
                            if (!chrome.runtime.lastError && tab && tab.title) {
                                tabTitle = tab.title.replace(/\s*-\s*Google Drive\s*$/i, '').trim() || 'Drive Video';
                            }
                            const existingTitleId = findDuplicateByTitle(tabTitle, requestId);
                            if (existingTitleId && capturedRequests[existingTitleId] && capturedRequests[existingTitleId].sourceType === 'workspace') {
                                return;
                            }
                            capturedRequests[requestId] = {
                                url: cleanUrl,
                                lastItagUrl: cleanUrl,
                                videoTitle: tabTitle,
                                quality: qualityMap[itag] || '',
                                method: 'GET',
                                timestamp: params.timestamp,
                                tabId: tabId,
                                capturedAt: Date.now(),
                                sourceType: 'videoplayback'
                            };
                            setTabDiagnostic(tabId, 'Captured direct videoplayback stream.');
                            persistState();
                        });
                    }
                } catch (e) {}
            }
        } else if (method === "Network.loadingFailed") {
            pendingNetworkRequests.delete(params.requestId);
        } else if (method === "Network.loadingFinished") {
            const requestId = params.requestId;
            if (capturedRequests[requestId] && pendingNetworkRequests.has(requestId)) {
                pendingNetworkRequests.delete(requestId);
                const sourceType = capturedRequests[requestId].sourceType || 'workspace';
                chrome.debugger.sendCommand(
                    { tabId: tabId },
                    "Network.getResponseBody",
                    { requestId: requestId },
                    (result) => {
                        if (chrome.runtime.lastError || !result || !result.body) {
                            setTabDiagnostic(tabId, 'getResponseBody failed: ' + (chrome.runtime.lastError ? chrome.runtime.lastError.message : 'empty body'));
                            return;
                        }
                        const decodedBody = decodeDebuggerBody(result.body, result.base64Encoded);
                        processCapturedResponseBody(requestId, tabId, decodedBody, sourceType);
                    }
                );
            }
        }
    });
});

function chunkedDownloadFn(url, videoTitle, requestId) {
    const CHUNK_SIZE  = 2 * 1024 * 1024;
    const CONCURRENCY = 6;
    const MAX_RETRIES = 8;
    const CHUNK_TIMEOUT_MS = 30000;
    const MIN_RELIABLE_SIZE = 256 * 1024;
    const STREAMING_MAX_RETRIES = 4;

    let isPaused    = false;
    let isCancelled = false;
    let messageListener = null;

    const abortController = (typeof AbortController !== 'undefined')
        ? new AbortController() : null;

    const sanitizeTitle = (raw) => {
        let t = (raw || 'video')
            .replace(/[\\/:*?"<>|]/g, '_')
            .replace(/\s+/g, ' ')
            .replace(/^[\s.]+|[\s.]+$/g, '')
            .replace(/\.mp4$/i, '');
        if (t.length > 200) t = t.substring(0, 200);
        return t + '.mp4';
    };

    const safeTitle = sanitizeTitle(videoTitle);

    const report = (status, completedBytes, totalBytes, percent, error) => {
        try {
            chrome.runtime.sendMessage({
                type: 'downloadProgressUpdate',
                requestId: requestId,
                status: status,
                completed: completedBytes,
                total: totalBytes,
                percent: percent,
                error: error
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
    };

    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const waitIfPaused = async () => {
        while (isPaused && !isCancelled) {
            await sleep(100);
        }
    };

    messageListener = (msg) => {
        if (!msg || msg.requestId !== requestId) return;
        if (msg.type === 'pauseDownload') {
            isPaused = true;
        } else if (msg.type === 'resumeDownload') {
            isPaused = false;
        } else if (msg.type === 'cancelDownload') {
            isCancelled = true;
            isPaused = false;
            if (abortController) {
                try { abortController.abort(); } catch (e) {}
            }
        }
    };
    try {
        chrome.runtime.onMessage.addListener(messageListener);
    } catch (e) {}

    const beforeUnloadHandler = (event) => {
        event.preventDefault();
        event.returnValue = 'A video download is still in progress. Are you sure you want to leave?';
        try {
            chrome.runtime.sendMessage({
                type: 'showPopup',
                requestId: requestId
            }, () => { void chrome.runtime.lastError; });
        } catch (e) {}
        return 'A video download is still in progress. Are you sure you want to leave?';
    };
    try {
        window.addEventListener('beforeunload', beforeUnloadHandler);
    } catch (e) {}

    const cleanup = () => {
        try {
            chrome.runtime.onMessage.removeListener(messageListener);
        } catch (e) {}
        try {
            window.removeEventListener('beforeunload', beforeUnloadHandler);
        } catch (e) {}
    };

    const triggerDownload = (blob) => {
        const downloadURL = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadURL;
        a.download = safeTitle;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => { try { URL.revokeObjectURL(downloadURL); } catch (e) {} }, 60000);
    };

    const isUrlExpired = (response) => {
        if (!response) return false;
        if (response.status === 403) return true;
        if (response.status === 410) return true;
        return false;
    };

    const isAbortError = (e) => {
        if (!e) return false;
        if (e.name === 'AbortError') return true;
        if (e.name === 'TimeoutError') return false;
        const msg = (e.message || '').toLowerCase();
        return msg.includes('abort') || msg.includes('signal is aborted');
    };

    const makeChunkedRequest = async (chunkUrl, start, end) => {
        const localController = (typeof AbortController !== 'undefined') ? new AbortController() : null;
        let timedOut = false;

        const timeoutId = setTimeout(() => {
            timedOut = true;
            if (localController) {
                try { localController.abort(); } catch (e) {}
            }
        }, CHUNK_TIMEOUT_MS);

        const pauseChecker = setInterval(() => {
            if (isCancelled) {
                if (localController) {
                    try { localController.abort(); } catch (e) {}
                }
            }
        }, 50);

        try {
            const response = await fetch(chunkUrl, {
                credentials: 'include',
                headers: {
                    Range: 'bytes=' + start + '-' + end
                },
                signal: localController ? localController.signal : undefined
            });
            return { response, controller: localController, timedOut: () => timedOut };
        } catch (err) {
            if (timedOut) {
                const te = new Error('Chunk request timed out');
                te.name = 'TimeoutError';
                throw te;
            }
            throw err;
        } finally {
            clearTimeout(timeoutId);
            clearInterval(pauseChecker);
        }
    };

    (async () => {
        try {
            report('starting', 0, 0, 0, null);

            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            let totalSize = 0;
            let rangeSupported = false;

            try {
                const probe = await fetch(url, {
                    credentials: 'include',
                    headers: { Range: 'bytes=0-0' },
                    signal: abortController ? abortController.signal : undefined
                });

                if (isUrlExpired(probe)) {
                    report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                    cleanup();
                    return;
                }

                if (probe.status === 206 || probe.ok) {
                    if (probe.status === 206) rangeSupported = true;

                    const cr = probe.headers.get('Content-Range');
                    if (cr) {
                        const m = cr.match(/\/(\d+)/);
                        if (m) {
                            totalSize = parseInt(m[1], 10);
                            rangeSupported = true;
                        }
                    }

                    if (!totalSize) {
                        const cl = probe.headers.get('Content-Length');
                        if (cl) {
                            const clNum = parseInt(cl, 10);
                            if (clNum > 1) {
                                totalSize = clNum;
                                rangeSupported = false;
                            }
                        }
                    }
                }

                try { await probe.arrayBuffer(); } catch (e) {}
            } catch (probeErr) {
                if (isCancelled) {
                    report('cancelled', 0, 0, 0, null);
                    cleanup();
                    return;
                }
            }

            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            if (!totalSize || totalSize < MIN_RELIABLE_SIZE || !rangeSupported) {
                await streamingDownload();
                return;
            }

            await chunkedDownload(totalSize);
        } catch (err) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, err && err.message ? err.message : String(err));
            }
            cleanup();
        }
    })();

    async function streamingDownload() {
        let lastErr = null;

        for (let attempt = 1; attempt <= STREAMING_MAX_RETRIES; attempt++) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
                cleanup();
                return;
            }

            let response;
            try {
                response = await fetch(url, {
                    credentials: 'include',
                    signal: abortController ? abortController.signal : undefined
                });
            } catch (e) {
                lastErr = e;
                if (isCancelled) {
                    report('cancelled', 0, 0, 0, null);
                    cleanup();
                    return;
                }
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            if (isUrlExpired(response)) {
                report('error', 0, 0, 0, 'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                cleanup();
                return;
            }

            if (!response.ok && response.status !== 206) {
                lastErr = new Error('HTTP ' + response.status);
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                break;
            }

            const contentLength = parseInt(response.headers.get('Content-Length') || '0', 10);
            const reader = response.body ? response.body.getReader() : null;
            const chunks = [];
            let received = 0;

            if (!reader) {
                try {
                    const blob = await response.blob();
                    triggerDownload(blob);
                    report('completed', blob.size, blob.size, 100, null);
                } catch (e) {
                    report('error', 0, 0, 0, e && e.message ? e.message : String(e));
                }
                cleanup();
                return;
            }

            try {
                while (true) {
                    if (isCancelled) {
                        try { reader.cancel(); } catch (e) {}
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    if (isPaused) {
                        report('paused', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                        await waitIfPaused();
                        if (isCancelled) {
                            try { reader.cancel(); } catch (e) {}
                            report('cancelled', received, contentLength, 0, null);
                            cleanup();
                            return;
                        }
                        report('downloading', received, contentLength,
                               contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                    }

                    const { done, value } = await reader.read();
                    if (done) break;
                    chunks.push(value);
                    received += value.byteLength;

                    const percent = contentLength > 0
                        ? Math.min(100, Math.round((received / contentLength) * 100))
                        : 0;
                    report('downloading', received, contentLength, percent, null);
                }

                const blob = new Blob(chunks, { type: 'video/mp4' });
                triggerDownload(blob);
                report('completed', blob.size, blob.size, 100, null);
                cleanup();
                return;
            } catch (e) {
                if (isCancelled) {
                    report('cancelled', received, contentLength, 0, null);
                    cleanup();
                    return;
                }
                if (isPaused) {
                    await waitIfPaused();
                    if (isCancelled) {
                        report('cancelled', received, contentLength, 0, null);
                        cleanup();
                        return;
                    }
                    report('downloading', received, contentLength,
                           contentLength > 0 ? Math.round((received / contentLength) * 100) : 0, null);
                    continue;
                }
                if (isAbortError(e) && !isCancelled) {
                    continue;
                }
                lastErr = e;
                if (attempt < STREAMING_MAX_RETRIES) {
                    await sleep(500 * attempt);
                    continue;
                }
                report('error', received, contentLength, 0,
                       e && e.message ? e.message : String(e));
                cleanup();
                return;
            }
        }

        if (lastErr) {
            if (isCancelled) {
                report('cancelled', 0, 0, 0, null);
            } else {
                report('error', 0, 0, 0, lastErr && lastErr.message ? lastErr.message : String(lastErr));
            }
        }
        cleanup();
    }

    async function chunkedDownload(totalSize) {
        const ranges = [];
        for (let start = 0; start < totalSize; start += CHUNK_SIZE) {
            const end = Math.min(start + CHUNK_SIZE - 1, totalSize - 1);
            ranges.push({ start: start, end: end });
        }

        report('downloading', 0, totalSize, 0, null);

        const chunks = new Array(ranges.length);
        let nextIndex = 0;
        let bytesDownloaded = 0;
        let lastReportTime = 0;

        async function worker() {
            while (true) {
                if (isCancelled) return;

                if (isPaused) {
                    await waitIfPaused();
                    if (isCancelled) return;
                }

                const index = nextIndex++;
                if (index >= ranges.length) return;

                const { start, end } = ranges[index];
                let chunkComplete = false;
                let rangeIgnored = false;

                for (let attempt = 1; attempt <= MAX_RETRIES && !chunkComplete; attempt++) {
                    if (isCancelled) return;
                    if (isPaused) {
                        await waitIfPaused();
                        if (isCancelled) return;
                    }

                    let response = null;
                    const getBackoffMs = (att) =>
                        Math.min(10000, 500 * Math.pow(1.6, att - 1)) + Math.floor(Math.random() * 250);

                    try {
                        const result = await makeChunkedRequest(url, start, end);
                        response = result.response;

                        if (response.status === 200 && !response.headers.get('Content-Range')) {
                            rangeIgnored = true;
                            break;
                        }
                        if (response.ok || response.status === 206) {
                            if (isUrlExpired(response)) {
                                report('error', bytesDownloaded, totalSize,
                                       Math.round((bytesDownloaded / totalSize) * 100),
                                       'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                                cleanup();
                                return;
                            }
                        } else {
                            if (isUrlExpired(response)) {
                                report('error', bytesDownloaded, totalSize,
                                       Math.round((bytesDownloaded / totalSize) * 100),
                                       'Video URL has expired. Reload the Drive tab to recapture a fresh URL.');
                                cleanup();
                                return;
                            }
                            response = null;
                        }
                    } catch (e) {
                        if (isCancelled) return;
                        if (isPaused) {
                            await waitIfPaused();
                            if (isCancelled) return;
                            attempt--;
                            continue;
                        }
                        if (isAbortError(e) && !isCancelled) {
                            attempt--;
                            continue;
                        }
                        response = null;
                    }

                    if (rangeIgnored) break;

                    if (!response) {
                        if (attempt < MAX_RETRIES) {
                            const waitMs = getBackoffMs(attempt);
                            const steps = Math.max(1, Math.floor(waitMs / 50));
                            for (let i = 0; i < steps; i++) {
                                if (isCancelled) return;
                                if (isPaused) break;
                                await sleep(50);
                            }
                            continue;
                        }
                        throw new Error('Chunk ' + (index + 1) + ' failed after ' + MAX_RETRIES + ' retries');
                    }

                    let data;
                    try {
                        data = await response.arrayBuffer();
                    } catch (e) {
                        if (isCancelled) return;
                        if (isPaused) {
                            await waitIfPaused();
                            if (isCancelled) return;
                            attempt--;
                            continue;
                        }
                        if (isAbortError(e) && !isCancelled) {
                            attempt--;
                            continue;
                        }
                        if (attempt < MAX_RETRIES) {
                            const waitMs = getBackoffMs(attempt);
                            const steps = Math.max(1, Math.floor(waitMs / 50));
                            for (let i = 0; i < steps; i++) {
                                if (isCancelled) return;
                                await sleep(50);
                            }
                            continue;
                        }
                        throw e;
                    }

                    if (isCancelled) return;

                    const expected = end - start + 1;
                    if (data.byteLength < expected) {
                        if (attempt < MAX_RETRIES) {
                            await sleep(200 * attempt);
                            continue;
                        }
                        throw new Error('Chunk ' + (index + 1) + ' short read: ' + data.byteLength + '/' + expected);
                    }
                    chunks[index] = (data.byteLength > expected) ? data.slice(0, expected) : data;
                    bytesDownloaded += chunks[index].byteLength;
                    chunkComplete = true;

                    const now = Date.now();
                    if (now - lastReportTime > 100 || bytesDownloaded >= totalSize) {
                        lastReportTime = now;
                        const percent = Math.min(100, Math.round((bytesDownloaded / totalSize) * 100));
                        report('downloading', bytesDownloaded, totalSize, percent, null);
                    }
                }

                if (isCancelled) return;
                if (rangeIgnored) {
                    throw new Error('Server ignored Range header. Cannot safely download in chunks. Try again or use a different video.');
                }
                if (!chunkComplete) {
                    throw new Error('Chunk ' + (index + 1) + ' failed after ' + MAX_RETRIES + ' retries');
                }
            }
        }

        try {
            await Promise.all(
                Array.from(
                    { length: Math.min(CONCURRENCY, ranges.length) },
                    () => worker()
                )
            );

            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalSize,
                       Math.round((bytesDownloaded / totalSize) * 100), null);
                cleanup();
                return;
            }

            const blob = new Blob(chunks, { type: 'video/mp4' });
            if (blob.size !== totalSize) {
                throw new Error('Final size mismatch: ' + blob.size + '/' + totalSize);
            }

            triggerDownload(blob);
            report('completed', blob.size, blob.size, 100, null);
        } catch (err) {
            if (isCancelled) {
                report('cancelled', bytesDownloaded, totalSize,
                       Math.round((bytesDownloaded / totalSize) * 100), null);
            } else {
                report('error', bytesDownloaded, totalSize,
                       Math.round((bytesDownloaded / totalSize) * 100),
                       err && err.message ? err.message : String(err));
            }
        } finally {
            cleanup();
        }
    }
}
