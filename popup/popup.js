// popup/popup.js
document.addEventListener('DOMContentLoaded', async () => {
  const startBtn = document.getElementById('start-btn');
  const langSelect = document.getElementById('lang-select');
  const errorMsg = document.getElementById('error-msg');

  const { ocrLang } = await chrome.storage.local.get('ocrLang');
  if (ocrLang) langSelect.value = ocrLang;

  langSelect.addEventListener('change', () => {
    chrome.storage.local.set({ ocrLang: langSelect.value });
  });

  startBtn.addEventListener('click', async () => {
    errorMsg.hidden = true;
    startBtn.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'START_SELECTION',
        lang: langSelect.value,
      });
      if (response && response.ok === false) throw new Error(response.error);
      window.close();
    } catch (err) {
      errorMsg.textContent = err.message || 'Could not start selection on this page.';
      errorMsg.hidden = false;
      startBtn.disabled = false;
    }
  });
});
