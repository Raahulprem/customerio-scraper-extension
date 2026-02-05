// content.js
// Runs in the Customer.io app pages. Scrapes the Newsletters/Broadcasts index and each detail page.
// Opens each newsletter in a new tab, scrapes content, then closes the tab.

// Prevent multiple injections - wrap everything in an IIFE
(function () {
  if (window.customerIOScraperLoaded) {
    console.log('Customer.io Scraper already loaded, skipping...');
    return; // Exit immediately to prevent any execution
  }

  window.customerIOScraperLoaded = true;

  const DATA_BATCH = [];
  let RUNNING = false;
  let CURRENT_TAB_ID = null;
  let SCRAPED_COUNT = 0;
  let TOTAL_COUNT = 0;

  // Debug: confirm content script loaded
  console.log('Customer.io Scraper content script loaded on:', location.href);

  // Utility: wait for selectors
  function waitFor(selector, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const t0 = performance.now();
      const timer = setInterval(() => {
        const el = document.querySelector(selector);
        if (el) {
          clearInterval(timer);
          resolve(el);
        } else if (performance.now() - t0 > timeout) {
          clearInterval(timer);
          reject(new Error(`Timeout waiting for ${selector}`));
        }
      }, 200);
    });
  }

  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  // Extract newsletter links from the index table rows
  function extractNewsletterLinks(root = document) {
    console.log('Extracting newsletter links from:', root === document ? 'current page' : 'fetched page');

    // Try multiple selectors for the table rows
    const rowSelectors = [
      'tr.cio-newsletters-list-item',
      'tr[class*="newsletter"]',
      'tr[class*="list-item"]',
      'tbody tr'
    ];

    let rows = [];
    for (const selector of rowSelectors) {
      rows = Array.from(root.querySelectorAll(selector));
      if (rows.length > 0) {
        console.log(`Found ${rows.length} rows using selector: ${selector}`);
        break;
      }
    }

    if (rows.length === 0) {
      console.log('No newsletter rows found. Available elements:', root.querySelectorAll('tr').length);
      return [];
    }

    const links = [];

    for (const row of rows) {
      try {
        // Get the newsletter link - try multiple selectors
        const linkSelectors = [
          'a[href*="/newsletters/"]',
          'a[href*="/broadcasts/newsletter/"]',
          'a[href*="/journeys/broadcasts/newsletter/"]'
        ];

        let linkEl = null;
        for (const selector of linkSelectors) {
          linkEl = row.querySelector(selector);
          if (linkEl) break;
        }

        if (!linkEl) continue;

        const url = linkEl.href;
        const title = linkEl.textContent?.trim() || '';

        // Get status badge to filter only sent newsletters - try multiple selectors
        const statusSelectors = [
          '.pluma-c-label-text',
          '[class*="label-text"]',
          '[class*="status"]',
          '.status'
        ];

        let status = '';
        for (const selector of statusSelectors) {
          const statusEl = row.querySelector(selector);
          if (statusEl) {
            status = statusEl.textContent?.trim() || '';
            break;
          }
        }

        // Also check the description text for "Sent" status
        const descEl = row.querySelector('p');
        if (descEl && descEl.textContent?.includes('Sent')) {
          status = 'Sent';
        }

        console.log(`Found newsletter: "${title}" - Status: "${status}"`);

        // Only include sent newsletters
        if (status === 'Sent' || descEl?.textContent?.includes('Sent')) {
          links.push({ url, title });
        }
      } catch (e) {
        console.warn('Error parsing row:', e);
      }
    }

    console.log(`Found ${links.length} sent newsletters`);
    return links;
  }

  // Build a URL with a specific page param
  function withPage(url, page) {
    const u = new URL(url, location.origin);
    u.searchParams.set('page', String(page));
    return u.toString();
  }

  // Determine if we are on a valid newsletters/broadcasts index route
  function isNewslettersIndexUrl(url) {
    const u = typeof url === 'string' ? new URL(url, location.origin) : url;
    const path = u.pathname;
    return /\/journeys\/newsletters/.test(path) || /\/journeys\/broadcasts\/newsletters/.test(path);
  }

  // Click-through pagination: process current page, then click Next until done
  async function processAllPagesByClickingNext() {
    const seen = new Set();
    let pageIndex = 1;
    while (RUNNING) {
      // Extract current page links
      const links = extractNewsletterLinks();
      console.log(`Page ${pageIndex}: found ${links.length} sent newsletters`);
      for (const link of links) {
        if (!RUNNING) break;
        if (seen.has(link.url)) continue;
        seen.add(link.url);
        console.log(`Scraping: ${link.title}`);
        try {
          const item = await scrapeNewsletterDetail(link.url);
          // Persist immediately
          await new Promise(res => {
            chrome.runtime.sendMessage({ type: 'APPEND_RESULTS', payload: [item] }, () => res());
          });
          SCRAPED_COUNT++;
          chrome.runtime.sendMessage({
            type: 'UPDATE_PROGRESS',
            payload: { current: SCRAPED_COUNT, total: TOTAL_COUNT || 0, currentItem: link.title }
          });
        } catch (e) {
          console.warn('Failed to scrape:', link.title, e);
        }
        await sleep(800 + Math.random() * 600);
      }

      // Try to click Next page
      const nextBtn = document.querySelector('button[aria-label="Next page"]:not([disabled])');
      if (!nextBtn) {
        console.log('No next page button or disabled. Pagination complete.');
        break;
      }
      // Capture a marker to detect content change
      const firstRowHref = document.querySelector('tr.cio-newsletters-list-item a[href]')?.getAttribute('href') || '';
      nextBtn.click();
      // Wait for list to update (href change or new rows)
      const updated = await new Promise(resolve => {
        const start = Date.now();
        const iv = setInterval(() => {
          const hrefNow = document.querySelector('tr.cio-newsletters-list-item a[href]')?.getAttribute('href') || '';
          if (hrefNow && hrefNow !== firstRowHref) { clearInterval(iv); resolve(true); }
          if (Date.now() - start > 15000) { clearInterval(iv); resolve(false); }
        }, 300);
      });
      if (!updated) {
        console.warn('Timed out waiting for next page to load. Stopping.');
        break;
      }
      pageIndex += 1;
      await sleep(400);
    }
  }

  // Scrape a single newsletter detail page by asking service worker to handle tab management
  async function scrapeNewsletterDetail(url) {
    return new Promise((resolve, reject) => {
      // Ask service worker to open tab and scrape
      chrome.runtime.sendMessage({
        type: 'SCRAPE_DETAIL_PAGE',
        url: url
      }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error('Failed to communicate with service worker: ' + chrome.runtime.lastError.message));
          return;
        }

        if (response && response.ok) {
          resolve(response.data);
        } else {
          reject(new Error(response?.error || 'Failed to scrape detail page'));
        }
      });
    });
  }


  // Set up message listener
  function setupMessageListener() {
    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      (async () => {
        if (msg?.type === 'SCRAPE_INDEX') {
          RUNNING = true;
          try {
            // Ensure we are on newsletters index; allow broadcasts/newsletters too
            const isIndex = isNewslettersIndexUrl(location.href);
            if (!isIndex) {
              // Try to navigate within SPA by clicking the sidebar link if present
              const link = Array.from(document.querySelectorAll('a[href*="/journeys/broadcasts/newsletters"], a[href*="/journeys/newsletters"]'))[0];
              if (link) { link.click(); await sleep(1500); }
            }
            // Wait for table/list to appear
            await waitFor('tr.cio-newsletters-list-item');

            // Unknown total ahead of time when clicking through; set to 0 and update as we go
            TOTAL_COUNT = 0;
            await processAllPagesByClickingNext();
            sendResponse({ ok: true, scraped: SCRAPED_COUNT });
          } catch (e) {
            console.error(e);
            sendResponse({ ok: false, error: String(e) });
          }
        }

        if (msg?.type === 'SCRAPER_STOP_NOW') {
          RUNNING = false;
          sendResponse({ ok: true });
        }
      })();
      return true;
    });
  }

  // Set up the message listener
  setupMessageListener();

})(); // End of IIFE