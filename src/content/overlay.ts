/**
 * SensiEdge floating action dock OVER Sensibull pages.
 * Isolated world + Shadow DOM: page CSS/JS cannot break it, it cannot
 * break the page. No page postMessage is trusted; actions go via
 * chrome.runtime to the service worker, which validates the sender.
 * No credentials, no orders, no third-party egress.
 */

const HOST_ID = 'sensiedge-floating-dock';
const STORAGE_KEY = 'sensiedge-overlay-ui';

interface OverlayStatus {
  label: string;
  live: boolean;
  builderEnabled: boolean;
  builderReason: string;
  scanner?: { state: string; configuredCount: number; scannedCount: number; staleCount: number; failedCount: number; poolSize: number; message?: string };
  scan: { scanning: boolean; done: number; total: number };
  autoOpen?: {
    mode: string;
    enabled: boolean;
    missingLabels: string[];
    lastMessage: string;
    lastError: string | null;
    waitingForLive: boolean;
  };
}

const ICONS: Record<string, string> = {
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>',
  dash: '<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
  scan: '<circle cx="12" cy="12" r="9"/><path d="M12 12 L18 6"/><circle cx="12" cy="12" r="1.5"/>',
  top: '<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M7 6H4a1 1 0 0 0-1 1c0 2 1.5 3 4 3M17 6h3a1 1 0 0 1 1 1c0 2-1.5 3-4 3"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.3"/><path d="M21 3v6h-6"/>',
  tabs: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18M7 7h.01M10 7h.01"/>',
  builder: '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18v3h3l6.3-6.3a4 4 0 0 0 5.4-5.4l-2.6 2.6-2.1-.5-.5-2.1z"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  play: '<path d="M6 4l14 8-14 8z"/>',
  ai: '<path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/><path d="M19 15l.8 2L22 18l-2.2 1L19 21l-.8-2L16 18l2.2-1z"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/>',
  chevron: '<path d="M6 9l6 6 6-6"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
};

function icon(name: string): string {
  return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ''}</svg>`;
}

function mount(): void {
  if (document.getElementById(HOST_ID)) return;
  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;inset:0;';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .dock { position:absolute; right:16px; bottom:16px; pointer-events:auto;
        font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        background:rgba(255,255,255,.97);
        color:#14181f;
        border:1px solid #d7dce6; border-radius:14px;
        box-shadow:0 10px 32px rgba(0,0,0,.28); padding:8px; width:196px;
        backdrop-filter: blur(8px); }
      .dock.collapsed { width:auto; padding:6px 8px; }
      .head { display:flex; align-items:center; gap:6px; cursor:grab; user-select:none; touch-action:none; }
      .head:active { cursor:grabbing; }
      .title { font-size:11px; font-weight:700; letter-spacing:.04em; }
      .dot { width:8px; height:8px; border-radius:50%; background:#8a93a6; flex:none; }
      .dot.live { background:#22c55e; } .dot.stale { background:#ef4444; }
      .status { font-size:10px; opacity:.85; margin:5px 0 7px; line-height:1.35; word-break:break-word; }
      .grid { display:grid; grid-template-columns:1fr 1fr; gap:5px; }
      button { display:flex; align-items:center; gap:5px; font-size:10.5px; font-weight:600;
        padding:6px 7px; border-radius:9px; cursor:pointer; text-align:left;
        border:1px solid #d7dce6;
        background:#f2f4f9; color:inherit; }
      button:hover:not(:disabled) { border-color:#3b82f6; }
      button:focus-visible { outline:2px solid #3b82f6; outline-offset:1px; }
      button:disabled { opacity:.45; cursor:not-allowed; }
      .icon-btn { padding:4px; border:none; background:transparent; }
      .msg { font-size:10px; margin-top:6px; opacity:.9; min-height:12px; }
      .hidden { display:none !important; }
    </style>
    <div class="dock" role="toolbar" aria-label="SensiEdge floating actions">
      <div class="head" data-drag title="Drag to move">
        <span aria-hidden="true">${icon('grip')}</span>
        <span class="dot" data-dot></span>
        <span class="title">SensiEdge</span>
        <span style="flex:1"></span>
        <button class="icon-btn" data-collapse aria-label="Collapse or expand dock" title="Collapse / expand">${icon('chevron')}</button>
      </div>
      <div data-body>
        <div class="status" data-status>UNAVAILABLE — checking extension state…</div>
        <div class="grid">
          <button data-action="open-sidepanel" aria-label="Open SensiEdge side panel" title="Open side panel">${icon('panel')} Panel</button>
          <button data-action="open-dashboard" aria-label="Open SensiEdge dashboard" title="Open dashboard">${icon('dash')} Dashboard</button>
          <button data-action="scan-universe" data-scan aria-label="Scan universe" title="Scan all indices + top F&O stocks">${icon('scan')} <span data-scan-label>Scan</span></button>
          <button data-action="top5" aria-label="Open global Top 5 strategies" title="Global Top 5 / Auto pick">${icon('top')} Top 5</button>
          <button data-action="refresh" aria-label="Refresh and resync data" title="Refresh / resync">${icon('refresh')} Refresh</button>
          <button data-action="open-suite" aria-label="Open 3 Sensibull tabs" title="Open Option Chain + Live Charts + OI">${icon('tabs')} 3 Tabs</button>
          <button data-action="open-builder" data-builder aria-label="Open selected strategy in Sensibull Builder" title="Builder (gated)">${icon('builder')} Builder</button>
          <button data-action="pause-scan" data-pause aria-label="Pause or resume scanner" title="Pause/resume managed scanner">${icon('pause')} <span data-pause-label>Pause</span></button>
          <button data-action="open-missing" aria-label="Open missing important Sensibull pages now" title="Open missing pages now (background, deduped)">${icon('tabs')} Missing</button>
          <button data-action="settings" aria-label="Open SensiEdge settings" title="Settings">${icon('settings')} Settings</button>
          <button data-action="ai-brief" aria-label="Open SensiEdge AI brief" title="AI Brief (opens SensiEdge; no key on this page)">${icon('ai')} AI Brief</button>
        </div>
        <div class="msg" data-msg role="status" aria-live="polite"></div>
      </div>
    </div>`;
  document.documentElement.appendChild(host);

  const dock = shadow.querySelector('.dock') as HTMLElement;
  const body = shadow.querySelector('[data-body]') as HTMLElement;
  const statusEl = shadow.querySelector('[data-status]') as HTMLElement;
  const dot = shadow.querySelector('[data-dot]') as HTMLElement;
  const msgEl = shadow.querySelector('[data-msg]') as HTMLElement;
  const builderBtn = shadow.querySelector('[data-builder]') as HTMLButtonElement;
  const scanBtn = shadow.querySelector('[data-scan]') as HTMLButtonElement;
  const scanLabel = shadow.querySelector('[data-scan-label]') as HTMLElement;
  const pauseLabel = shadow.querySelector('[data-pause-label]') as HTMLElement;

  let collapsed = false;
  const applyCollapsed = () => {
    dock.classList.toggle('collapsed', collapsed);
    body.classList.toggle('hidden', collapsed);
  };
  const persist = () => {
    try {
      const rect = dock.getBoundingClientRect();
      void chrome.storage.local.set({
        [STORAGE_KEY]: { x: rect.left, y: rect.top, collapsed },
      });
    } catch { /* storage unavailable */ }
  };
  try {
    void chrome.storage.local.get(STORAGE_KEY).then((res) => {
      const saved = res?.[STORAGE_KEY] as { x?: number; y?: number; collapsed?: boolean } | undefined;
      if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
        dock.style.left = `${Math.max(4, Math.min(saved.x, window.innerWidth - 80))}px`;
        dock.style.top = `${Math.max(4, Math.min(saved.y, window.innerHeight - 60))}px`;
        dock.style.right = 'auto';
        dock.style.bottom = 'auto';
      }
      collapsed = Boolean(saved?.collapsed);
      applyCollapsed();
    }).catch(() => {});
  } catch { /* ignore */ }

  (shadow.querySelector('[data-collapse]') as HTMLButtonElement).addEventListener('click', (e) => {
    e.stopPropagation();
    collapsed = !collapsed;
    applyCollapsed();
    persist();
  });

  // Drag (pointer events only on dock head)
  const head = shadow.querySelector('[data-drag]') as HTMLElement;
  head.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const rect = dock.getBoundingClientRect();
    const dx = e.clientX - rect.left;
    const dy = e.clientY - rect.top;
    head.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const x = Math.max(4, Math.min(ev.clientX - dx, window.innerWidth - rect.width - 4));
      const y = Math.max(4, Math.min(ev.clientY - dy, window.innerHeight - rect.height - 4));
      dock.style.left = `${x}px`;
      dock.style.top = `${y}px`;
      dock.style.right = 'auto';
      dock.style.bottom = 'auto';
    };
    const up = () => {
      head.removeEventListener('pointermove', move);
      head.removeEventListener('pointerup', up);
      head.removeEventListener('pointercancel', up);
      persist();
    };
    head.addEventListener('pointermove', move);
    head.addEventListener('pointerup', up);
    head.addEventListener('pointercancel', up);
  });

  const send = (payload: unknown): Promise<{ ok: boolean; error?: string; message?: string; overlay?: OverlayStatus } | undefined> =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          void chrome.runtime.lastError;
          resolve(resp);
        });
      } catch {
        resolve(undefined);
      }
    });

  const renderStatus = (st: OverlayStatus | undefined) => {
    if (!st) {
      const ctxLost = !chrome.runtime?.id;
      statusEl.textContent = ctxLost
        ? 'Extension reloaded — refresh this Sensibull tab once.'
        : 'UNAVAILABLE — extension state not reachable';
      dot.className = 'dot stale';
      builderBtn.disabled = true;
      builderBtn.title = ctxLost ? 'Refresh this Sensibull tab to reconnect' : 'Unavailable';
      return;
    }
    const ao = st.autoOpen;
    const aoText = !ao
      ? ''
      : ao.mode === 'off'
        ? ' • Auto-open OFF'
        : ao.waitingForLive
          ? ' • Auto-open: waiting for LIVE…'
          : ao.missingLabels.length > 0
            ? ` • Auto-open ON, missing ${ao.missingLabels.join(', ')}`
            : ' • Auto-open ON';
    const scannerText = st.scanner ? ` • Scanner ${st.scanner.state} ${st.scanner.scannedCount}/${st.scanner.configuredCount} pool ${st.scanner.poolSize}` : '';
    statusEl.textContent = st.label + aoText + scannerText;
    statusEl.title = ao?.lastError ?? ao?.lastMessage ?? '';
    dot.className = `dot ${st.live ? 'live' : 'stale'}`;
    builderBtn.disabled = !st.builderEnabled;
    builderBtn.title = st.builderReason;
    const paused = st.scanner?.state === 'paused' || st.scanner?.state === 'auth_required';
    pauseLabel.textContent = paused ? 'Resume' : 'Pause';
    const pauseBtn = shadow.querySelector('[data-pause]') as HTMLButtonElement | null;
    if (pauseBtn) pauseBtn.dataset.action = paused ? 'resume-scan' : 'pause-scan';
    if (st.scanner?.state === 'running') {
      scanLabel.textContent = `${st.scanner.scannedCount}/${st.scanner.configuredCount} ■`;
      scanBtn.dataset.action = 'stop-scan';
      scanBtn.title = 'Stop managed scanner';
    } else {
      scanLabel.textContent = 'Scan';
      scanBtn.dataset.action = 'scan-universe';
      scanBtn.title = 'Open dashboard to start managed universe scan';
    }
  };

  const poll = async () => {
    const resp = await send({ type: 'OVERLAY_STATUS' });
    renderStatus(resp?.ok ? resp.overlay : undefined);
  };
  void poll();
  const pollId = window.setInterval(() => {
    if (!chrome.runtime?.id || !document.getElementById(HOST_ID)) {
      window.clearInterval(pollId);
      return;
    }
    if (!document.hidden) void poll();
  }, 10000);

  shadow.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.dataset.action;
      if (!action) return;
      btn.disabled = true;
      const resp = await send({ type: 'OVERLAY_ACTION', action });
      if (btn !== builderBtn) btn.disabled = false;
      msgEl.textContent = !chrome.runtime?.id
        ? 'Extension reloaded — refresh this tab once.'
        : (resp?.message ?? resp?.error ?? 'No response from extension.');
      if (resp?.overlay) renderStatus(resp.overlay);
      else void poll();
    });
  });
}

function ensureMounted(): void {
  try {
    mount();
  } catch {
    /* never break the Sensibull page */
  }
}

ensureMounted();
// Survive SPA navigation / DOM replacement.
const observer = new MutationObserver(() => {
  if (!chrome.runtime?.id) {
    observer.disconnect();
    window.clearInterval(ensureTimer);
    return;
  }
  if (!document.getElementById(HOST_ID)) ensureMounted();
});
observer.observe(document.documentElement, { childList: true });
const ensureTimer = window.setInterval(() => {
  if (!chrome.runtime?.id) {
    observer.disconnect();
    window.clearInterval(ensureTimer);
    return;
  }
  ensureMounted();
}, 5000);
