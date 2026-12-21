const egoEl = document.getElementById("ego");
const syncEl = document.getElementById("sync");
const portEl = document.getElementById("port");
const tokenEl = document.getElementById("token");
const saveBtn = document.getElementById("save");
const statusEl = document.getElementById("status");

chrome.storage.local.get({ port: 18765, token: "", sync: false, ego: false }).then((cfg) => {
  portEl.value = String(cfg.port);
  tokenEl.value = cfg.token;
  syncEl.checked = cfg.sync;
  egoEl.checked = cfg.ego;
});

saveBtn.addEventListener("click", async () => {
  const port = Number(portEl.value) || 18765;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    statusEl.textContent = "端口范围为 1–65535";
    return;
  }
  const token = tokenEl.value.trim();
  await chrome.storage.local.set({ port, token, sync: syncEl.checked, ego: egoEl.checked });
  statusEl.textContent = await chrome.runtime.sendMessage("report");
});
