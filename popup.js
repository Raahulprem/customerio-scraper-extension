
const stateEl = document.getElementById('state');
const countEl = document.getElementById('count');
const progressEl = document.getElementById('progress');
const progressTextEl = document.getElementById('progressText');
const currentItemEl = document.getElementById('currentItem');
const startBtn = document.getElementById('start');
const stopBtn = document.getElementById('stop');
const exportJsonBtn = document.getElementById('exportJson');
const exportCsvBtn = document.getElementById('exportCsv');
const clearBtn = document.getElementById('clear');

async function refreshState() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (resp?.ok) {
    stateEl.textContent = resp.state?.running ? 'running' : 'idle';
    countEl.textContent = String(resp.count || 0);

    // Show progress if running and has progress data
    if (resp.state?.running && resp.state?.progress) {
      progressEl.style.display = 'block';
      progressTextEl.textContent = `${resp.state.progress.current}/${resp.state.progress.total}`;
      currentItemEl.textContent = resp.state.progress.currentItem || '-';
    } else {
      progressEl.style.display = 'none';
    }
  } else {
    stateEl.textContent = 'error';
  }
}

startBtn.addEventListener('click', async () => {
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'START_SCRAPE' });
    if (resp?.ok) {
      console.log('Scrape started:', resp);
    } else {
      alert('Failed to start: ' + (resp?.error || 'Unknown error'));
    }
  } catch (e) {
    alert('Extension error: ' + e.message);
  }
  setTimeout(refreshState, 500);
});

stopBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'STOP_SCRAPE' });
  await chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    if (tabs[0]?.id) chrome.tabs.sendMessage(tabs[0].id, { type: 'SCRAPER_STOP_NOW' });
  });
  setTimeout(refreshState, 300);
});

exportJsonBtn.addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'EXPORT_JSON' });
  if (r?.ok) alert(`Exported ${r.count} items to JSON.`);
});

exportCsvBtn.addEventListener('click', async () => {
  const r = await chrome.runtime.sendMessage({ type: 'EXPORT_CSV' });
  if (r?.ok) alert(`Exported ${r.count} items to CSV.`);
});

clearBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'CLEAR_DATA' });
  await refreshState();
});

refreshState();
setInterval(refreshState, 1500);
