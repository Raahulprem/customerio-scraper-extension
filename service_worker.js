
// service_worker.js (MV3)
// Coordinates scraping by messaging the active tab's content script.
// Stores results in chrome.storage.local and enables exporting via the popup.

const STATE_KEY = 'cio_scrape_state';
const DATA_KEY = 'cio_scrape_data';

// Function to be injected into detail pages for scraping
async function scrapeDetailPageContent() {
  const waitFor = (selector, timeout = 15000) => new Promise((resolve, reject) => {
    const start = Date.now();
    const iv = setInterval(() => {
      const el = document.querySelector(selector);
      if (el) { clearInterval(iv); resolve(el); }
      if (Date.now() - start > timeout) { clearInterval(iv); reject(new Error('Timeout ' + selector)); }
    }, 200);
  });
  const getText = (sel) => (document.querySelector(sel)?.textContent || '').trim();

  // Ensure Overview page content is loaded
  try { await waitFor('header.fly-page-header h3.fly-page-header__title', 8000); } catch { }
  // Wait for metrics block specifically
  try { await waitFor('.cio-metric-summary__sent dt, .cio-metric-summary .stats-container', 12000); } catch { }

  // ID and Title
  const idMatch = location.href.match(/newsletters\/([a-zA-Z0-9_-]+)/);
  const id = idMatch ? idMatch[1] : null;
  const title = getText('header.fly-page-header h3.fly-page-header__title');
  const status = getText('.fly-page-header__primary .pluma-c-label-text');

  // Sent time (may not always exist on this view)
  const sentAt = getText('time[datetime], .fly-page-header [data-testid="sent-at"]');

  // Audience (fallback empty if unavailable here)
  const audience = getText('[data-testid="audience"], [class*="Recipients"]');

  // Metrics using specific summary class hooks present on Overview
  const readInt = (s) => {
    if (!s) return 0;
    const m = String(s).replace(/[,\s]/g, '').match(/\d+(?:\.\d+)?/);
    return m ? Number(m[0]) : 0;
  };
  const readPct = (s) => {
    if (!s) return 0;
    const m = String(s).match(/\d+(?:\.\d+)?%/);
    return m ? Number(m[0].replace('%', '')) : 0;
  };

  const metrics = {};
  const text = (sel) => (document.querySelector(sel)?.textContent || '').trim();
  // Emails sent
  metrics.sent = readInt(text('.cio-metric-summary__sent dt'));
  // Delivered
  metrics.deliveredPct = readPct(text('.cio-metric-summary__delivered dt'));
  metrics.delivered = readInt(text('.cio-metric-summary__delivered dd'));
  // Opened
  metrics.openedPct = readPct(text('.cio-metric-summary__opened dt'));
  metrics.opened = readInt(text('.cio-metric-summary__opened dd'));
  // Clicked
  metrics.clickedPct = readPct(text('.cio-metric-summary__clicked dt'));
  metrics.clicked = readInt(text('.cio-metric-summary__clicked dd'));
  // Clicked to opened
  metrics.clickedToOpenedPct = readPct(text('.cio-metric-summary__clicked_to_opened dt'));
  // Converted
  metrics.convertedPct = readPct(text('.cio-metric-summary__converted dt'));
  metrics.converted = readInt(text('.cio-metric-summary__converted dd'));
  // Unsubscribed, Bounced, Failed
  metrics.unsubscribed = readInt(text('.cio-metric-summary__unsubscribed dd'));
  metrics.bounced = readInt(text('.cio-metric-summary__bounced dd'));
  metrics.failed = readInt(text('.cio-metric-summary__failed dd'));

  // Navigate to Content tab and try to capture HTML
  let htmlBody = '';
  try {
    const contentLink = document.querySelector('a[href*="/overview/content"], a[href$="/content"]');
    if (contentLink) {
      contentLink.click();
      await waitFor('a.fly-nav-strip__link.active[href*="/content"]', 8000);
      // Try to find iframe with srcdoc or accessible DOM
      await new Promise(r => setTimeout(r, 500));
      // Try to read subject shown on the Content page
      try {
        const labels = Array.from(document.querySelectorAll('label'));
        const subjLabel = labels.find(l => /Subject/i.test((l.textContent || '').trim()))
        if (subjLabel) {
          const valEl = subjLabel.parentElement?.nextElementSibling || subjLabel.closest('.pluma-u-flex-row')?.querySelector('.pluma-u-ml-300');
          if (valEl) window.__scrapedSubject = (valEl.textContent || '').trim();
        }
      } catch { }
      const iframe = document.querySelector('iframe');
      if (iframe) {
        try {
          if (iframe.hasAttribute('srcdoc')) {
            htmlBody = iframe.getAttribute('srcdoc') || '';
          } else if (iframe.contentDocument) {
            htmlBody = iframe.contentDocument.body?.innerHTML || '';
          }
        } catch { }
      }
      if (!htmlBody) {
        const code = document.querySelector('textarea, [data-testid="html-editor"], pre code');
        if (code) htmlBody = code.textContent || '';
      }
      if (!htmlBody) {
        const preview = Array.from(document.querySelectorAll('[class*="preview"], [id*="preview"]'))
          .map(n => n.innerHTML?.trim())
          .find(Boolean);
        if (preview) htmlBody = preview;
      }
    }
  } catch { }

  // Navigate to Recipients tab to extract targeting info
  const audienceDetails = { pageUrl: '', summaryText: '', chips: [], conditions: [], sentTo: '', htmlSnippet: '' };
  try {
    const recipientsLink = document.querySelector('a[href*="/overview/recipients"], a[href$="/recipients"]');
    if (recipientsLink) {
      recipientsLink.click();
      await waitFor('a.fly-nav-strip__link.active[href*="/recipients"]', 8000);
      await new Promise(r => setTimeout(r, 500));
      audienceDetails.pageUrl = location.href;
      // Collect any visible chips/labels that often represent filters/segments
      audienceDetails.chips = Array.from(document.querySelectorAll('.pluma-c-label-text, .fly-tag, .pluma-c-badge, .pluma-c-chip'))
        .map(n => (n.textContent || '').trim())
        .filter(Boolean)
        .slice(0, 50);
      // Extract explicit conditions blocks (operator + segment)
      audienceDetails.conditions = Array.from(document.querySelectorAll('.cio-condition-viewer .cio-condition-viewer__content')).map(c => {
        const operator = (c.querySelector('span')?.textContent || '').trim();
        let segment = '';
        const labelEl = c.querySelector('.data-source-label .truncate');
        if (labelEl) segment = (labelEl.textContent || '').trim();
        if (!segment) {
          const label = c.querySelector('.data-source-label');
          if (label) segment = (label.textContent || '').trim();
        }
        return { operator, segment };
      }).filter(x => x.operator || x.segment);

      // Find "Sent to:" value in Send options section
      try {
        const sectionTitles = Array.from(document.querySelectorAll('h3.fly-card__section-title'));
        const sendOptionsTitle = sectionTitles.find(h => /Send options/i.test((h.textContent || '').trim()));
        if (sendOptionsTitle) {
          const section = sendOptionsTitle.closest('.fly-card__section');
          const strong = section?.querySelector('p strong');
          if (strong) audienceDetails.sentTo = (strong.textContent || '').trim();
        }
      } catch { }

      // Summary text from the main content area
      const container = document.querySelector('.page-content') || document.body;
      const text = (container.innerText || '').replace(/\s+/g, ' ').trim();
      if (!audienceDetails.summaryText) audienceDetails.summaryText = text.slice(0, 2000);
      audienceDetails.htmlSnippet = (container.innerHTML || '').slice(0, 4000);
    }
  } catch { }

  const subject = window.__scrapedSubject || '';
  return { id, url: location.href, title, subject, status, sentAt, audience, metrics, htmlBody, audienceDetails };
}

// Helper function to parse metric values
function parseMetricValue(value) {
  if (!value) return 0;

  // Handle percentages
  if (value.includes('%')) {
    return parseFloat(value.replace('%', '')) || 0;
  }

  // Handle "k" suffix
  if (value.includes('k')) {
    return parseFloat(value.replace('k', '')) * 1000 || 0;
  }

  // Handle regular numbers
  return parseFloat(value.replace(/,/g, '')) || 0;
}

// Ensure storage defaults
chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.set({ [STATE_KEY]: { running: false, startedAt: null }, [DATA_KEY]: [] });
});

// Messages from popup or content scripts
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'START_SCRAPE') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab) return sendResponse({ ok: false, error: 'No active tab' });

      // Check if we're on the right domain
      if (!tab.url?.includes('customer.io')) {
        return sendResponse({ ok: false, error: 'Please navigate to customer.io first' });
      }

      await chrome.storage.local.set({ [STATE_KEY]: { running: true, startedAt: Date.now() } });

      // Always inject content script (it has guards against multiple injection)
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js']
        });
        await new Promise(r => setTimeout(r, 1000)); // Wait for injection
        console.log('Content script injected successfully');
      } catch (injectError) {
        console.log('Content script injection failed:', injectError.message);
        return sendResponse({ ok: false, error: 'Failed to inject content script: ' + injectError.message });
      }

      // Ask content script to begin crawl on the current page
      chrome.tabs.sendMessage(tab.id, { type: 'SCRAPE_INDEX' }, (resp) => {
        if (chrome.runtime.lastError) {
          sendResponse({ ok: false, error: 'Content script not responding: ' + chrome.runtime.lastError.message });
        } else {
          sendResponse({ ok: true, note: 'Scrape started', response: resp });
        }
      });
      return true; // async
    }

    if (msg?.type === 'STOP_SCRAPE') {
      await chrome.storage.local.set({ [STATE_KEY]: { running: false, startedAt: null } });
      sendResponse({ ok: true });
    }

    if (msg?.type === 'APPEND_RESULTS') {
      // Append new batch to storage
      const cur = (await chrome.storage.local.get([DATA_KEY]))[DATA_KEY] || [];
      const next = cur.concat(msg.payload || []);
      await chrome.storage.local.set({ [DATA_KEY]: next });
      sendResponse({ ok: true, count: next.length });
    }

    if (msg?.type === 'UPDATE_PROGRESS') {
      // Store progress update
      await chrome.storage.local.set({
        [STATE_KEY]: {
          running: true,
          startedAt: Date.now(),
          progress: msg.payload
        }
      });
      sendResponse({ ok: true });
    }

    if (msg?.type === 'CLEAR_DATA') {
      await chrome.storage.local.set({ [DATA_KEY]: [] });
      sendResponse({ ok: true });
    }

    if (msg?.type === 'GET_STATE') {
      const state = (await chrome.storage.local.get([STATE_KEY]))[STATE_KEY];
      const data = (await chrome.storage.local.get([DATA_KEY]))[DATA_KEY] || [];
      sendResponse({ ok: true, state, count: data.length });
    }

    if (msg?.type === 'GET_DATA') {
      const data = (await chrome.storage.local.get([DATA_KEY]))[DATA_KEY] || [];
      sendResponse({ ok: true, data });
    }

    if (msg?.type === 'SCRAPE_DETAIL_PAGE') {
      // Handle tab creation and scraping from service worker
      try {
        const tab = await chrome.tabs.create({ url: msg.url, active: false });

        // Wait for tab to load
        await new Promise((resolve) => {
          const checkTab = () => {
            chrome.tabs.get(tab.id, (tabInfo) => {
              if (chrome.runtime.lastError) {
                resolve();
                return;
              }
              if (tabInfo.status === 'complete') {
                resolve();
              } else {
                setTimeout(checkTab, 500);
              }
            });
          };
          setTimeout(checkTab, 1000);
        });

        // Inject scraping function and get results
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: scrapeDetailPageContent
        });

        // Close the tab
        await chrome.tabs.remove(tab.id);

        if (results && results[0] && results[0].result) {
          sendResponse({ ok: true, data: results[0].result });
        } else {
          sendResponse({ ok: false, error: 'No data scraped' });
        }
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }
    }
  })();
  return true; // keeps the message channel open for async
});

// Helper to generate CSV
function toCSV(rows) {
  if (!rows || !rows.length) return '';
  const headers = Array.from(new Set(rows.flatMap(r => Object.keys(flatten(r)))));
  const lines = [headers.join(',')];
  for (const r of rows) {
    const fr = flatten(r);
    const line = headers.map(h => csvEscape(fr[h] ?? '')).join(',');
    lines.push(line);
  }
  return lines.join('\n');

  function flatten(obj, prefix = '', res = {}) {
    for (const [k, v] of Object.entries(obj || {})) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
        flatten(v, key, res);
      } else {
        res[key] = Array.isArray(v) ? JSON.stringify(v) : v;
      }
    }
    return res;
  }
  function csvEscape(val) {
    const s = String(val);
    if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  }
}

// Export handlers
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'EXPORT_JSON') {
      const data = (await chrome.storage.local.get([DATA_KEY]))[DATA_KEY] || [];
      // Use data URL instead of Blob URL (URL.createObjectURL not available in MV3 SW)
      const jsonStr = JSON.stringify(data, null, 2);
      const dataUrl = 'data:application/json;charset=utf-8,' + encodeURIComponent(jsonStr);
      await chrome.downloads.download({
        url: dataUrl,
        filename: `customerio_export_${Date.now()}.json`,
        saveAs: true
      });
      sendResponse({ ok: true, count: data.length });
    }
    if (msg?.type === 'EXPORT_CSV') {
      const data = (await chrome.storage.local.get([DATA_KEY]))[DATA_KEY] || [];
      const csv = toCSV(data);
      const dataUrl = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
      await chrome.downloads.download({
        url: dataUrl,
        filename: `customerio_export_${Date.now()}.csv`,
        saveAs: true
      });
      sendResponse({ ok: true, count: data.length });
    }
  })();
  return true;
});
