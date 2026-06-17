// Toolbar popup: toggle the in-page panel on the active Facebook tab.
document.getElementById("toggle").addEventListener("click", async () => {
  const note = document.getElementById("note");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https:\/\/(www|web)\.facebook\.com\//.test(tab.url || "")) {
    note.textContent = "Open your Facebook Page tab first, then click here.";
    note.style.color = "#c62828";
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: "fri-toggle-panel" }, (resp) => {
    if (chrome.runtime.lastError) {
      note.textContent = "Reload the Facebook tab once, then try again.";
      note.style.color = "#c62828";
      return;
    }
    note.textContent = resp && resp.visible ? "Panel shown." : "Panel hidden.";
    note.style.color = "#8a8d91";
    window.close();
  });
});
