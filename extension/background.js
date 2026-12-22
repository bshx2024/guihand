// ==========================================
// GuiHand Background Service Worker
// (CDP 物理级操控 + CDP 原生截屏缩放 + 标签组隔离并发底座)
// ==========================================

// 点击插件图标时打开侧边栏
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('设置侧边栏行为失败:', err));
}

// --------------------------------------------------------------------------
// 1. CDP (Chrome DevTools Protocol) 物理级模拟点击与贝塞尔轨迹内核
// --------------------------------------------------------------------------

// 存储已挂载调试器的 Tab 缓存集合
const attachedTabs = new Set();

// 监听调试器被外部/浏览器断开事件，及时清理缓存避免后续命令静默失败
if (chrome.debugger && chrome.debugger.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (source && source.tabId !== undefined) {
      attachedTabs.delete(source.tabId);
    }
  });
}

async function attachCDP(tabId) {
  if (attachedTabs.has(tabId)) return;
  return new Promise((resolve, reject) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      if (chrome.runtime.lastError) {
        if (chrome.runtime.lastError.message.includes('Already attached')) {
          attachedTabs.add(tabId);
          return resolve();
        }
        return reject(new Error(chrome.runtime.lastError.message));
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
}

async function detachCDP(tabId) {
  if (!attachedTabs.has(tabId)) return;
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

function sendCDPCommand(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      resolve({ timedOut: true });
    }, 2500);
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      clearTimeout(timer);
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || '';
        if (msg.includes('not attached') || msg.includes('Detached')) {
          attachedTabs.delete(tabId);
        }
        return resolve({ error: msg });
      }
      resolve(result || {});
    });
  });
}

// 三阶贝塞尔曲线算法 + 随机微小抖动 (Jitter)
function generateBezierPath(startX, startY, endX, endY, steps = 25) {
  const points = [];
  const controlX = (startX + endX) / 2 + (Math.random() * 120 - 60);
  const controlY = (startY + endY) / 2 + (Math.random() * 120 - 60);

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = Math.pow(1 - t, 2) * startX + 2 * (1 - t) * t * controlX + Math.pow(t, 2) * endX;
    const y = Math.pow(1 - t, 2) * startY + 2 * (1 - t) * t * controlY + Math.pow(t, 2) * endY;
    const jitterX = x + (Math.random() * 2 - 1);
    const jitterY = y + (Math.random() * 2 - 1);
    points.push({ x: Math.round(jitterX), y: Math.round(jitterY) });
  }
  return points;
}

// 辅助：校验 CDP 命令结果并在失败时抛出异常以触发降级逻辑
function assertCDPResult(res, context) {
  if (res && (res.error || res.timedOut)) {
    throw new Error(`CDP ${context} 失败: ${res.error || 'timeout'}`);
  }
}

// CDP 物理轨迹点击管道 (isTrusted === true)
async function cdpPhysicalClick(tabId, targetX, targetY) {
  await attachCDP(tabId);
  await sendCDPCommand(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    const startPos = { x: Math.floor(Math.random() * 300 + 100), y: Math.floor(Math.random() * 300 + 100) };
    const path = generateBezierPath(startPos.x, startPos.y, targetX, targetY, 20 + Math.floor(Math.random() * 10));

    // 1. 模拟鼠标沿贝塞尔轨迹移动 (mouseMoved)
    for (const pt of path) {
      const moveRes = await sendCDPCommand(tabId, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: pt.x,
        y: pt.y,
        button: "none"
      });
      assertCDPResult(moveRes, 'mouseMoved');
      await new Promise(r => setTimeout(r, Math.floor(Math.random() * 8 + 6)));
    }

    // 2. 模拟物理按下 (mousePressed)
    const downRes = await sendCDPCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: targetX,
      y: targetY,
      button: "left",
      clickCount: 1
    });
    assertCDPResult(downRes, 'mousePressed');

    // 3. 模拟物理按压延迟 (Human Dwell Time: 65ms ~ 125ms)
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 60 + 65)));

    // 4. 模拟物理释放 (mouseReleased)
    const upRes = await sendCDPCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: targetX,
      y: targetY,
      button: "left",
      clickCount: 1
    });
    assertCDPResult(upRes, 'mouseReleased');

    return { success: true, isTrusted: true, x: targetX, y: targetY };
  } catch (err) {
    throw err;
  }
}

// CDP 模拟物理滚动 (mouseWheel)
async function cdpPhysicalScroll(tabId, deltaY = 300) {
  await attachCDP(tabId);
  const steps = 4 + Math.floor(Math.random() * 3);
  const chunkY = Math.floor(deltaY / steps);
  for (let i = 0; i < steps; i++) {
    await sendCDPCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: 300,
      y: 300,
      deltaX: 0,
      deltaY: chunkY
    });
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * 150 + 200)));
  }
}

// CDP 模拟物理键盘按键与原生文本插入 (Input.dispatchKeyEvent / Input.insertText)
async function cdpPhysicalType(tabId, text) {
  await attachCDP(tabId);
  await sendCDPCommand(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    if (text.length <= 60) {
      // 短文本（如姓名、邮箱、网址）：逐字派发原生物理按键事件，真实 isTrusted
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        const downRes = await sendCDPCommand(tabId, "Input.dispatchKeyEvent", {
          type: "keyDown",
          text: char,
          unmodifiedText: char
        });
        assertCDPResult(downRes, 'keyDown');
        const upRes = await sendCDPCommand(tabId, "Input.dispatchKeyEvent", {
          type: "keyUp"
        });
        assertCDPResult(upRes, 'keyUp');
        const jitter = Math.floor(Math.random() * 25 + 20); // 20ms ~ 45ms 击键微延迟
        await new Promise(r => setTimeout(r, jitter));
      }
    } else {
      // 长文本（评论正文）：分段模拟按键文本流注入，保留原生 isTrusted 输入管道与输入事件
      const chunkSize = 25;
      for (let i = 0; i < text.length; i += chunkSize) {
        const chunk = text.slice(i, i + chunkSize);
        const insRes = await sendCDPCommand(tabId, "Input.insertText", { text: chunk });
        assertCDPResult(insRes, 'insertText');
        const pause = Math.floor(Math.random() * 40 + 30); // 30ms ~ 70ms 块间延迟
        await new Promise(r => setTimeout(r, pause));
      }
    }
    return { success: true };
  } catch (err) {
    throw err;
  }
}

// --------------------------------------------------------------------------
// 2. CDP 原生截屏缩放求解算法 (借鉴自 browser-hands)
// --------------------------------------------------------------------------
const MAX_EDGE = 1568; // 长边上限
const TILE = 28; // 切块边长
const MAX_TILES = 1568; // 块数上限

const fits = (w, h) => w <= MAX_EDGE && h <= MAX_EDGE && Math.ceil(w / TILE) * Math.ceil(h / TILE) <= MAX_TILES;
const scaledH = (w2, w, h) => Math.max(1, Math.round((w2 * h) / w));

function targetSize(w, h) {
  if (fits(w, h)) return [w, h];
  if (h > w) {
    const [a, b] = targetSize(h, w);
    return [b, a];
  }
  let lo = 1;
  let hi = Math.min(w, MAX_EDGE);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid, scaledH(mid, w, h))) lo = mid;
    else hi = mid - 1;
  }
  return [lo, scaledH(lo, w, h)];
}

const clampScale = (s) => (typeof s === 'number' && Number.isFinite(s) && s >= 0.1 && s <= 1 ? s : 1);

// 原生通过 CDP DevTools 协议获取按比例由浏览器内核硬件加速缩放的截图，完全免除页面注入 canvas 重新编码导致的 CPU 飙升与内存占用
async function cdpCaptureScaledScreenshot(tabId, options = {}) {
  const { scale = 1, quality = 80, format = 'jpeg' } = options;
  await attachCDP(tabId);

  // 1. 获取目标视口真实尺寸与设备像素比
  const r = await sendCDPCommand(tabId, 'Runtime.evaluate', {
    expression: '({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1, x: window.scrollX || 0, y: window.scrollY || 0 })',
    returnByValue: true
  });
  const v = r?.result?.value;
  const vpWidth = Number(v?.width) || 1280;
  const vpHeight = Number(v?.height) || 800;
  const dpr = Number(v?.dpr) > 0 ? Number(v.dpr) : 1;

  const physW = Math.round(vpWidth * dpr);
  const physH = Math.round(vpHeight * dpr);

  // 2. 求解最佳适配目标尺寸，限制在合理 Token 消耗和像素边长以内
  const [frameWidth] = targetSize(physW, physH);
  const s = clampScale(scale);
  const wantW = Math.max(1, Math.round(frameWidth * s));
  const wantH = Math.max(1, Math.round((physH * Math.min(1, frameWidth / physW)) * s));

  // 缩放系数直接传递给 DevTools Protocol clip.scale
  const clipScale = Math.min(1, wantW / (vpWidth * dpr));

  const params = {
    format: format === 'png' ? 'png' : 'jpeg',
    captureBeyondViewport: false,
    fromSurface: true,
    clip: {
      x: Number(v?.x) || 0,
      y: Number(v?.y) || 0,
      width: vpWidth,
      height: vpHeight,
      scale: clipScale
    }
  };
  if (params.format === 'jpeg') {
    params.quality = quality;
  }

  const shot = await sendCDPCommand(tabId, 'Page.captureScreenshot', params);
  if (!shot || !shot.data) {
    throw new Error('CDP 未返回任何截图数据');
  }

  return {
    dataUrl: `data:image/${params.format};base64,${shot.data}`,
    base64: shot.data,
    format: params.format,
    width: wantW,
    height: wantH,
    viewport: { width: vpWidth, height: vpHeight, dpr }
  };
}

// --------------------------------------------------------------------------
// 3. Chrome 标签组（Tab Groups）多任务隔离池 (工业级多任务并发底座)
// --------------------------------------------------------------------------
const SESSION_GROUP_COLORS = ['cyan', 'blue', 'green', 'purple', 'orange', 'yellow', 'pink', 'red'];
let groupColorIdx = 0;
// 多任务实例池: Map<sessionId, { sessionId, groupId, tabId, windowId, taskName, color, status }>
const isolatedTabSessions = new Map();

async function getOrCreateIsolatedGroup(initialUrl = 'about:blank', sessionId = null, taskName = 'Auto-Pilot') {
  const sid = sessionId || `task_${Date.now()}`;

  // 1. 若已有该 session 的专属记录且标签页仍然存活
  if (isolatedTabSessions.has(sid)) {
    const sess = isolatedTabSessions.get(sid);
    try {
      const tab = await chrome.tabs.get(sess.tabId);
      if (tab) {
        return { ...sess, tab };
      }
    } catch (e) {
      isolatedTabSessions.delete(sid);
    }
  }

  // 2. 新建后台专属隔离标签 (active: false，绝不抢占用户当前视窗与焦点！)
  const newTab = await chrome.tabs.create({
    url: initialUrl,
    active: false
  });

  const assignedColor = SESSION_GROUP_COLORS[groupColorIdx++ % SESSION_GROUP_COLORS.length];
  const newSession = {
    sessionId: sid,
    tabId: newTab.id,
    windowId: newTab.windowId,
    groupId: null,
    taskName: taskName,
    color: assignedColor,
    status: 'ready'
  };

  registerTabWatchdog(newTab.id);

  // 3. 专属彩色标签组绑定与重命名
  if (chrome.tabs.group) {
    try {
      const groupId = await chrome.tabs.group({
        tabIds: [newTab.id],
        createProperties: { windowId: newTab.windowId }
      });
      newSession.groupId = groupId;
      if (chrome.tabGroups && chrome.tabGroups.update) {
        await chrome.tabGroups.update(groupId, {
          title: `🤖 [${taskName}] [就绪]`,
          color: assignedColor,
          collapsed: false
        });
      }
    } catch (err) {
      console.warn('[GuiHand] 创建 Tab Group 失败 (降级为独立标签页运行):', err);
    }
  }

  isolatedTabSessions.set(sid, newSession);
  return { ...newSession, tab: newTab };
}

async function updateIsolatedGroupStatus(statusText, color = null, sessionId = null) {
  const sid = sessionId || Array.from(isolatedTabSessions.keys())[0];
  if (!sid || !isolatedTabSessions.has(sid)) return;

  const sess = isolatedTabSessions.get(sid);
  if (sess && sess.groupId && chrome.tabGroups && chrome.tabGroups.update) {
    try {
      await chrome.tabGroups.update(sess.groupId, {
        title: `🤖 [${sess.taskName || 'Auto-Pilot'}] [${statusText}]`,
        color: color || sess.color || 'cyan'
      });
    } catch (e) {}
  }
}

// --------------------------------------------------------------------------
// 3.1 Per-Tab 看门狗 (45 秒硬超时) 与标签页生命周期回收
// --------------------------------------------------------------------------
const tabWatchdogs = new Map();
const TAB_WATCHDOG_TIMEOUT_MS = 45000; // 45 秒硬超时看门狗

function registerTabWatchdog(tabId) {
  clearTabWatchdog(tabId);
  const timer = setTimeout(async () => {
    console.warn(`[GuiHand Watchdog] ⚠️ 标签页 #${tabId} 超过 45 秒未收到完成信号，触发硬超时自动回收！`);
    try {
      if (attachedTabs.has(tabId)) {
        await detachCDP(tabId);
      }
      await chrome.tabs.remove(tabId);
    } catch (e) {
    } finally {
      tabWatchdogs.delete(tabId);
    }
  }, TAB_WATCHDOG_TIMEOUT_MS);

  tabWatchdogs.set(tabId, {
    timer,
    createdAt: Date.now(),
    lastActiveAt: Date.now()
  });
}

function refreshTabWatchdog(tabId) {
  if (tabId && tabWatchdogs.has(tabId)) {
    const entry = tabWatchdogs.get(tabId);
    clearTimeout(entry.timer);
    entry.lastActiveAt = Date.now();
    entry.timer = setTimeout(async () => {
      console.warn(`[GuiHand Watchdog] ⚠️ 标签页 #${tabId} 超过 45 秒无新操作信号，触发硬超时自动回收！`);
      try {
        if (attachedTabs.has(tabId)) {
          await detachCDP(tabId);
        }
        await chrome.tabs.remove(tabId);
      } catch (e) {}
      tabWatchdogs.delete(tabId);
    }, TAB_WATCHDOG_TIMEOUT_MS);
  }
}

function clearTabWatchdog(tabId) {
  if (tabId && tabWatchdogs.has(tabId)) {
    clearTimeout(tabWatchdogs.get(tabId).timer);
    tabWatchdogs.delete(tabId);
  }
}

// 标签被关闭时的自愈保护与清理
chrome.tabs.onRemoved.addListener((closedTabId) => {
  clearTabWatchdog(closedTabId);
  if (attachedTabs.has(closedTabId)) {
    attachedTabs.delete(closedTabId);
  }
  for (const [sid, sess] of isolatedTabSessions.entries()) {
    if (sess.tabId === closedTabId) {
      isolatedTabSessions.delete(sid);
      break;
    }
  }
});

// 若任务标签弹出了子页面 (弹窗/新窗口)，自动吸纳进对应任务的专属隔离组
chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.openerTabId) {
    for (const [sid, sess] of isolatedTabSessions.entries()) {
      if (sess.tabId === tab.openerTabId && sess.groupId) {
        try {
          if (chrome.tabs.group) {
            await chrome.tabs.group({ tabIds: [tab.id], groupId: sess.groupId });
          }
        } catch (e) {}
        break;
      }
    }
  }
});

// --------------------------------------------------------------------------
// 4. 消息通信与指令分发管道
// --------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;
  // 仅接受本扩展自身页面发出的内部消息
  if (sender.id !== chrome.runtime.id) return false;

  // 4.0 侧边栏请求立即重连本地 Bridge
  if (message.type === 'GUIHAND_RECONNECT_BRIDGE') {
    connectNativeHost();
    connectBridgeWebSocket();
    sendResponse({ success: true });
    return false;
  }

  // 4.1 CDP 物理点击
  if (message.type === 'CDP_PHYSICAL_CLICK') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        const res = await cdpPhysicalClick(tabId, message.x, message.y);
        sendResponse({ success: true, data: res });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.2 CDP 模拟物理滚动
  if (message.type === 'CDP_PHYSICAL_SCROLL') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        await cdpPhysicalScroll(tabId, message.deltaY || 300);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.2.1 CDP 物理按键与原生打字
  if (message.type === 'CDP_PHYSICAL_TYPE') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        await cdpPhysicalType(tabId, message.text || '');
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.3 CDP 文字定位点击
  if (message.type === 'CDP_CLICK_BY_TEXT') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }

        const [{ result: coords }] = await chrome.scripting.executeScript({
          target: { tabId: tabId },
          func: (searchText) => {
            const els = Array.from(document.querySelectorAll('*'));
            const target = els.find(el => {
              const text = (el.innerText || '').trim();
              return text.toLowerCase() === searchText.trim().toLowerCase() || text.includes(searchText);
            });
            if (!target) return null;
            target.scrollIntoView({ block: 'center', behavior: 'smooth' });
            const rect = target.getBoundingClientRect();
            return {
              x: Math.round(rect.left + rect.width / 2),
              y: Math.round(rect.top + rect.height / 2),
              text: target.innerText.trim()
            };
          },
          args: [message.text]
        });

        if (!coords) {
          sendResponse({ success: false, error: `未在页面中找到文本为 "${message.text}" 的元素` });
          return;
        }

        await new Promise(r => setTimeout(r, 400));
        const cdpRes = await cdpPhysicalClick(tabId, coords.x, coords.y);
        sendResponse({ success: true, data: { ...cdpRes, text: coords.text } });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.4 🌟 CDP 原生截屏缩放接口 (学习自 browser-hands)
  if (message.type === 'CDP_CAPTURE_SCREENSHOT') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (!tabId) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) throw new Error('未找到活跃标签页。');
          tabId = tab.id;
        }
        const shotResult = await cdpCaptureScaledScreenshot(tabId, message.options || {});
        sendResponse({ success: true, data: shotResult });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.5 🌟 Auto-Pilot 专属隔离标签组管理接口 (支持多任务实例池与专属标签页)
  if (message.type === 'GUIHAND_GET_GROUP') {
    (async () => {
      try {
        const session = await getOrCreateIsolatedGroup(
          message.url || 'about:blank',
          message.sessionId || null,
          message.taskName || 'Auto-Pilot'
        );
        sendResponse({ success: true, data: session });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.type === 'GUIHAND_SET_STATUS') {
    (async () => {
      try {
        await updateIsolatedGroupStatus(message.statusText, message.color, message.sessionId);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.5.1 🌟 人类主动聚焦查看指定任务专属标签页 (绝不自动偷切焦点)
  if (message.type === 'GUIHAND_FOCUS_TAB') {
    (async () => {
      try {
        let targetTabId = message.tabId;
        if (!targetTabId && message.sessionId && isolatedTabSessions.has(message.sessionId)) {
          targetTabId = isolatedTabSessions.get(message.sessionId).tabId;
        }
        if (!targetTabId && isolatedTabSessions.size > 0) {
          const first = isolatedTabSessions.values().next().value;
          if (first) targetTabId = first.tabId;
        }
        if (targetTabId) {
          await chrome.tabs.update(targetTabId, { active: true });
          const t = await chrome.tabs.get(targetTabId).catch(() => null);
          if (t && t.windowId) {
            await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
          }
        }
        sendResponse({ success: true, tabId: targetTabId });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  // 4.6 网址临时渲染截图 (已升级优先使用标签组隔离与 CDP 原生硬件缩放)
  if (message.type === 'CAPTURE_URL_SCREENSHOT') {
    (async () => {
      try {
        const targetUrl = message.url;
        if (!targetUrl) throw new Error('缺少目标网址 URL');

        // 在标签组中打开或创建临时 Tab
        const tempTab = await chrome.tabs.create({ url: targetUrl, active: false });

        // 等待网页完全加载
        await new Promise((resolve) => {
          const listener = (tabId, changeInfo) => {
            if (tabId === tempTab.id && changeInfo.status === 'complete') {
              chrome.tabs.onUpdated.removeListener(listener);
              resolve();
            }
          };
          chrome.tabs.onUpdated.addListener(listener);
          setTimeout(resolve, 8000); // 8秒超时保护
        });

        // 缓冲确保动效/字体渲染完整
        await new Promise(r => setTimeout(r, 1200));

        // 尝试通过 CDP 原生缩放截屏
        let dataUrl;
        try {
          const cdpShot = await cdpCaptureScaledScreenshot(tempTab.id, { quality: 80, scale: 0.8 });
          dataUrl = cdpShot.dataUrl;
        } catch (cdpErr) {
          // 降级使用 captureVisibleTab
          await chrome.tabs.update(tempTab.id, { active: true });
          await new Promise(r => setTimeout(r, 300));
          dataUrl = await new Promise((resolve, reject) => {
            chrome.tabs.captureVisibleTab(tempTab.windowId, { format: 'jpeg', quality: 80 }, (res) => {
              if (chrome.runtime.lastError || !res) return reject(new Error('截图失败'));
              resolve(res);
            });
          });
        }

        // 清理临时 Tab
        await chrome.tabs.remove(tempTab.id).catch(() => {});

        sendResponse({ success: true, dataUrl });
      } catch (err) {
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }
});

// --------------------------------------------------------------------------
// 5. 辅助函数：TabId 智能解析与页面加载等待 (无侵入、不抢焦点)
// --------------------------------------------------------------------------
async function resolveTabId(providedTabId) {
  if (providedTabId !== undefined && providedTabId !== null) {
    const num = typeof providedTabId === 'string' ? parseInt(providedTabId, 10) : providedTabId;
    if (!isNaN(num)) {
      return num;
    }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && tab.id) {
    return tab.id;
  }
  throw new Error('未提供有效 tabId 且当前无活跃标签页');
}

const MIN_TAB_LOAD_TIMEOUT_MS = 100;
const MAX_TAB_LOAD_TIMEOUT_MS = 120000;

function clampActionTimeout(timeoutMs, fallbackMs = 25000) {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) return fallbackMs;
  const ms = Math.trunc(n);
  if (ms < MIN_TAB_LOAD_TIMEOUT_MS) return MIN_TAB_LOAD_TIMEOUT_MS;
  if (ms > MAX_TAB_LOAD_TIMEOUT_MS) return MAX_TAB_LOAD_TIMEOUT_MS;
  return ms;
}

function waitForTabLoaded(tabId, timeoutMs = 25000) {
  const clamped = clampActionTimeout(timeoutMs, 25000);
  const safeTimeoutMs = clamped <= MAX_TAB_LOAD_TIMEOUT_MS ? clamped : MAX_TAB_LOAD_TIMEOUT_MS;
  return new Promise((resolve) => {
    let finished = false;
    const start = Date.now();

    const cleanup = () => {
      finished = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
    };

    const timer = setTimeout(() => {
      if (!finished) {
        cleanup();
        resolve({ loaded: false, timeout: true, elapsed: Date.now() - start });
      }
    }, safeTimeoutMs);

    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        if (!finished) {
          const elapsed = Date.now() - start;
          cleanup();
          resolve({ loaded: true, timeout: false, elapsed });
        }
      }
    };

    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs.get(tabId).then(t => {
      if (t && t.status === 'complete' && !finished) {
        const elapsed = Date.now() - start;
        cleanup();
        resolve({ loaded: true, timeout: false, elapsed });
      }
    }).catch(() => {});
  });
}

// --------------------------------------------------------------------------
// 5.9 远程指令安全护栏 (纵深防御：即使本地 Bridge 被滥用也无法越权)
//   - 只允许白名单内的动作名
//   - 只允许 http/https/about:blank，拒绝 chrome://、扩展页、file://、javascript: 等
//   - 网页访问权限需用户在侧边栏显式授予 (optional_host_permissions)
// --------------------------------------------------------------------------
const WEB_ORIGINS = ['http://*/*', 'https://*/*'];
const REMOTE_ACTIONS = new Set([
  'open_sidepanel', 'create_tab', 'close_tab', 'navigate', 'click', 'type',
  'screenshot', 'getElements', 'scroll', 'keypress', 'waitForElement',
  'waitForLoad', 'getActiveTab', 'getTabContent', 'listTabs', 'cleanup_context',
  'keep_video_playing', 'highlight', 'clear_highlight',
]);
const NO_TAB_ACTIONS = new Set(['open_sidepanel', 'listTabs', 'cleanup_context', 'create_tab']);
const PROTECTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];

function isSafeWebUrl(url, { allowEmpty = true } = {}) {
  if (url === 'about:blank') return true;
  if (!url) return allowEmpty;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return !PROTECTED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch {
    return false;
  }
}

async function hasWebAccess() {
  try {
    return await chrome.permissions.contains({ origins: WEB_ORIGINS });
  } catch {
    return false;
  }
}

async function guardRemoteAction(action, data = {}) {
  if (!REMOTE_ACTIONS.has(action)) {
    throw new Error(`GuiHand 扩展拒绝未授权的远程动作: ${action}`);
  }
  if ((action === 'navigate' || action === 'create_tab') && data.url && !isSafeWebUrl(data.url)) {
    throw new Error('GuiHand 扩展仅允许打开 http/https 网页 (已拒绝 chrome://、扩展页、file://、javascript: 等)');
  }
  if (action === 'open_sidepanel' || action === 'listTabs') return;
  if (!(await hasWebAccess())) {
    throw new Error('GuiHand 尚未获得网页访问权限：请打开 GuiHand 侧边栏点击「授予网页访问权限」后重试');
  }
  if (NO_TAB_ACTIONS.has(action)) return;
  const tabId = await resolveTabId(data.tabId);
  const tab = await chrome.tabs.get(tabId);
  const url = tab.pendingUrl || tab.url || '';
  if (!isSafeWebUrl(url, { allowEmpty: false })) {
    throw new Error(`GuiHand 扩展拒绝操作受保护或无法验证 URL 的页面 (${url.split('?')[0].slice(0, 80)})`);
  }
}

async function handleRemoteAction(action, data = {}) {
  await guardRemoteAction(action, data);
  return handleBackgroundAction(action, data);
}

// --------------------------------------------------------------------------
// 6. 统一底层标签页独立动作处理器 (彻底解耦全局 Active Tab，支持纯后台运行)
// --------------------------------------------------------------------------
async function handleBackgroundAction(action, data = {}) {
  // 6.0 唤起/打开 GuiHand 侧边栏界面
  if (action === 'open_sidepanel') {
    let sidepanelOpened = false;
    let targetWindowId = null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab) targetWindowId = tab.windowId;
      if (targetWindowId && chrome.sidePanel && chrome.sidePanel.open) {
        await chrome.sidePanel.open({ windowId: targetWindowId });
        sidepanelOpened = true;
      }
    } catch (e) {
      console.warn('[GuiHand] chrome.sidePanel.open 需要用户手势，降级以全功能页面打开:', e.message);
    }

    if (!sidepanelOpened) {
      const sidepanelUrl = chrome.runtime.getURL('sidepanel.html');
      const newTab = await chrome.tabs.create({ url: sidepanelUrl, active: true });
      return { success: true, mode: 'tab', tabId: newTab.id, url: sidepanelUrl };
    }
    return { success: true, mode: 'native_sidepanel', windowId: targetWindowId };
  }

  // 6.1 静默创建后台隔离标签页 (active: false)
  if (action === 'create_tab') {
    const { url = 'about:blank' } = data;
    const newTab = await chrome.tabs.create({ url, active: false });
    registerTabWatchdog(newTab.id);
    let safeUrl = 'about:blank';
    try {
      const parsed = new URL(String(url));
      safeUrl = parsed.origin !== 'null' ? `${parsed.origin}${parsed.pathname}` : String(url).split(/[?#]/)[0];
    } catch {
      safeUrl = String(url || '').split(/[?#]/)[0];
    }
    const logSafeUrl = String(safeUrl).replace(/[\r\n\p{Cc}]/gu, '');
    console.log(`[GuiHand Background] 静默创建后台隔离标签页 #${Number(newTab.id)} (URL: ${logSafeUrl})`);
    return { success: true, tabId: newTab.id };
  }

  // 6.2 安全销毁指定标签页
  if (action === 'close_tab') {
    const targetTabId = data.tabId;
    if (!targetTabId) throw new Error('缺少 tabId 参数');
    clearTabWatchdog(targetTabId);
    if (attachedTabs.has(targetTabId)) {
      await detachCDP(targetTabId).catch(() => {});
    }
    await chrome.tabs.remove(targetTabId).catch(() => {});
    const numericTabId = Number(targetTabId);
    console.log(`[GuiHand Background] 已安全销毁标签页 #${Number.isInteger(numericTabId) ? numericTabId : 'invalid'}`);
    return { success: true, tabId: targetTabId };
  }

  // 6.3 页面导航 (若提供 tabId 则坚决不切前台，保持后台运行)
  if (action === 'navigate') {
    const { url, tabId } = data;
    if (!url) throw new Error('缺少 url 参数');
    if (tabId) {
      refreshTabWatchdog(tabId);
      await chrome.tabs.update(tabId, { url });
      const loadRes = await waitForTabLoaded(tabId, data.timeout || 25000);
      return { success: true, tabId, url, ...loadRes };
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id) {
        await chrome.tabs.update(tab.id, { url });
        const loadRes = await waitForTabLoaded(tab.id, data.timeout || 25000);
        return { success: true, tabId: tab.id, url, ...loadRes };
      } else {
        const newTab = await chrome.tabs.create({ url, active: true });
        const loadRes = await waitForTabLoaded(newTab.id, data.timeout || 25000);
        return { success: true, tabId: newTab.id, url, ...loadRes };
      }
    }
  }

  // 6.4 模拟真实点击 (支持指定 tabId，优先 CDP 物理轨迹，降级 DOM 点击)
  if (action === 'click') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, text } = data;
    if (!selector && !text) throw new Error('缺少 selector 或 text 参数');

    let clickSuccess = false;
    try {
      const [{ result: coords }] = await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, txt) => {
          let el = sel ? document.querySelector(sel) : null;
          if (!el && txt) {
            const candidates = Array.from(document.querySelectorAll('button, a, div, span, p, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]')).filter(node => {
              if (node.offsetHeight <= 0 || node.offsetWidth <= 0) return false;
              return (node.innerText || node.textContent || '').trim() === txt.trim();
            });
            el = candidates[candidates.length - 1] || null;
          }
          if (!el) return null;
          // 使用 instant 滚动确保 getBoundingClientRect 获取的是滚动完成后的准确坐标
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const rect = el.getBoundingClientRect();
          return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        },
        args: [selector || null, text || null]
      });
      if (coords) {
        const cdpRes = await cdpPhysicalClick(targetTabId, coords.x, coords.y);
        if (cdpRes && cdpRes.success) clickSuccess = true;
      }
    } catch (e) {}

    if (!clickSuccess) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, txt) => {
          let el = sel ? document.querySelector(sel) : null;
          if (!el && txt) {
            const candidates = Array.from(document.querySelectorAll('button, a, div, span, p, li, label, [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"]')).filter(node => {
              if (node.offsetHeight <= 0 || node.offsetWidth <= 0) return false;
              return (node.innerText || node.textContent || '').trim() === txt.trim();
            });
            el = candidates[candidates.length - 1] || null;
          }
          if (!el) throw new Error('未找到元素: ' + (sel || txt));
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          el.click();
          return true;
        },
        args: [selector || null, text || null]
      });
    }
    return { success: true, tabId: targetTabId };
  }

  // 6.5 模拟真实输入 (支持指定后台 tabId：开启 CDP 焦点模拟并在输入后核验值，未落入时自动降级原生 Setter)
  if (action === 'type') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, text, humanLike = true } = data;
    const expectedText = text || '';
    if (!selector) throw new Error('缺少 selector 参数');

    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: (sel, clearFirst) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error('未找到输入框: ' + sel);
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();
        if (clearFirst) {
          if (el.isContentEditable) {
            el.textContent = '';
          } else if ('value' in el && el.value) {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) nativeSetter.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        }
      },
      args: [selector, Boolean(humanLike)]
    });

    let typedByCdp = false;
    if (humanLike) {
      try {
        await cdpPhysicalType(targetTabId, expectedText);
        const verifyRes = await chrome.scripting.executeScript({
          target: { tabId: targetTabId },
          func: (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            return el.isContentEditable ? (el.innerText || el.textContent || '') : String(el.value ?? '');
          },
          args: [selector]
        });
        const actualVal = verifyRes && verifyRes[0] ? verifyRes[0].result : null;
        typedByCdp = actualVal === expectedText;
      } catch (e) {}
    }

    if (!typedByCdp) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel, val) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('未找到输入框: ' + sel);
          el.focus();
          if (el.isContentEditable) {
            el.textContent = val;
          } else {
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            if (nativeSetter) {
              nativeSetter.call(el, val);
            } else {
              el.value = val;
            }
          }
          el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: val }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        },
        args: [selector, expectedText]
      });
    }
    return { success: true, tabId: targetTabId, isCdp: typedByCdp };
  }

  // 6.6 CDP 原生硬件加速截屏 (原生支持后台 Tab，免去前台激活)
  if (action === 'screenshot') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    try {
      const shotResult = await cdpCaptureScaledScreenshot(targetTabId, data.options || { quality: 80, scale: 0.8 });
      return { dataUrl: shotResult.dataUrl, width: shotResult.width, height: shotResult.height, isNativeCdp: true, tabId: targetTabId };
    } catch (e) {
      return new Promise((resolve, reject) => {
        chrome.tabs.captureVisibleTab(null, { format: 'jpeg', quality: 80 }, (dataUrl) => {
          if (chrome.runtime.lastError || !dataUrl) {
            return reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : '截图返回为空'));
          }
          resolve({ dataUrl, tabId: targetTabId });
        });
      });
    }
  }

  // 6.7 提取页面交互元素 (在指定后台 Tab 中执行：表单/按钮优先 + 自动选择器兜底 + 零空字段)
  if (action === 'getElements') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => {
        const esc = (s) => (window.CSS && typeof CSS.escape === 'function' ? CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));
        const attrSel = (tag, attr, val) => `${tag}[${attr}=${JSON.stringify(val)}]`;
        const isUnique = (sel) => {
          try { return document.querySelectorAll(sel).length === 1; } catch { return false; }
        };
        const buildSelector = (el, tag) => {
          if (el.id) return `#${esc(el.id)}`;
          if (el.name) {
            const byName = attrSel(tag, 'name', el.name);
            if (isUnique(byName)) return byName;
          }
          const aria = (el.getAttribute('aria-label') || '').trim();
          if (aria && aria.length <= 48) {
            const byAria = attrSel(tag, 'aria-label', aria);
            if (isUnique(byAria)) return byAria;
          }
          const ph = (el.getAttribute('placeholder') || '').trim();
          if (ph && ph.length <= 48) {
            const byPh = attrSel(tag, 'placeholder', ph);
            if (isUnique(byPh)) return byPh;
          }
          const tp = (el.getAttribute('type') || '').trim();
          if (tp && (tag === 'input' || tag === 'button')) {
            const byType = attrSel(tag, 'type', tp);
            if (isUnique(byType)) return byType;
          }
          return el.name ? attrSel(tag, 'name', el.name) : null;
        };
        const priorityOf = (el) => {
          const tag = el.tagName.toLowerCase();
          if (tag === 'input' || tag === 'textarea' || tag === 'select') return 0;
          if (tag === 'button' || el.getAttribute('role') === 'button') return 1;
          return 2;
        };
        const visible = Array.from(document.querySelectorAll('input, textarea, select, button, [role="button"], a'))
          .filter(el => el.offsetHeight > 0 && el.offsetWidth > 0);
        visible.sort((a, b) => priorityOf(a) - priorityOf(b));
        return visible.slice(0, 80).map(el => {
          const tag = el.tagName.toLowerCase();
          const entry = { tag };
          if (el.id) entry.id = el.id;
          if (el.name) entry.name = el.name;
          const sel = buildSelector(el, tag);
          if (sel) entry.selector = sel;
          const label = (el.innerText || el.getAttribute('aria-label') || el.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 60);
          if (label) entry.text = label;
          if ('value' in el && typeof el.value === 'string' && el.value.length > 0) {
            entry.value = el.value.slice(0, 80);
          }
          return entry;
        });
      }
    });
    return results && results[0] ? results[0].result : [];
  }

  // 6.8 模拟物理滚动
  if (action === 'scroll') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { direction, amount = 400 } = data;
    const deltaY = direction === 'up' ? -amount : amount;
    try {
      await cdpPhysicalScroll(targetTabId, deltaY);
    } catch (e) {
      await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (dy) => { window.scrollBy({ top: dy, behavior: 'smooth' }); },
        args: [deltaY]
      });
    }
    return { success: true, tabId: targetTabId };
  }

  // 6.9 键盘按键模拟
  if (action === 'keypress') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { key, selector } = data;
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: (k, sel) => {
        const target = sel ? document.querySelector(sel) : document.activeElement || document.body;
        if (!target) throw new Error('未找到按键目标元素');
        if (typeof target.focus === 'function') target.focus();
        const keyMap = { Enter: 13, Escape: 27, Tab: 9, Backspace: 8, Space: 32, ' ': 32 };
        const code = keyMap[k] || 0;
        const init = {
          key: k,
          code: k === ' ' ? 'Space' : k,
          keyCode: code,
          which: code,
          bubbles: true,
          cancelable: true
        };
        target.dispatchEvent(new KeyboardEvent('keydown', init));
        if (k === 'Enter' || (typeof k === 'string' && k.length === 1)) {
          target.dispatchEvent(new KeyboardEvent('keypress', init));
        }
        target.dispatchEvent(new KeyboardEvent('keyup', init));
      },
      args: [key, selector || null]
    });
    return { success: true, tabId: targetTabId };
  }

  // 6.10 等待特定元素出现
  if (action === 'waitForElement') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const { selector, timeout = 10000 } = data;
    const safeTimeout = clampActionTimeout(timeout, 10000);
    const start = Date.now();
    while (Date.now() - start < safeTimeout) {
      const res = await chrome.scripting.executeScript({
        target: { tabId: targetTabId },
        func: (sel) => !!document.querySelector(sel),
        args: [selector]
      });
      if (res && res[0] && res[0].result) {
        return { success: true, found: true, elapsed: Date.now() - start, tabId: targetTabId };
      }
      await new Promise(r => setTimeout(r, 400));
    }
    throw new Error(`等待元素 [${selector}] 超时 (${safeTimeout}ms)`);
  }

  // 6.11 等待页面加载完成
  if (action === 'waitForLoad') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const res = await waitForTabLoaded(targetTabId, data.timeout || 15000);
    return { success: true, tabId: targetTabId, ...res };
  }

  // 6.12 提取页面正文 Markdown 内容
  if (action === 'getActiveTab' || action === 'getTabContent') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => ({
        title: document.title,
        url: window.location.href,
        content: document.body ? document.body.innerText : ''
      })
    });
    return results && results[0] ? results[0].result : { title: '', url: '', content: '' };
  }

  // 6.13 列出所有标签页
  if (action === 'listTabs') {
    const tabs = await chrome.tabs.query({});
    return tabs.map(t => ({ id: t.id, title: t.title, url: t.url, groupId: t.groupId, active: t.active }));
  }

  // 6.13.5 网页内瞄准高亮覆盖层 (鼠标完全穿透 + 自动 TTL 消亡看门狗，绝不残留)
  if (action === 'highlight') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const selector = typeof data.selector === 'string' ? data.selector.slice(0, 300) : '';
    const text = typeof data.text === 'string' ? data.text.slice(0, 120) : '';
    const label = typeof data.label === 'string' ? data.label.slice(0, 80) : '';
    const tone = data.tone === 'warn' || data.tone === 'ok' ? data.tone : 'target';
    const ttlMs = Math.min(8000, Math.max(250, Number(data.ttlMs) || 1800));
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      args: [selector, text, label, tone, ttlMs],
      func: (sel, needle, badgeLabel, toneKind, ttl) => {
        const prev = document.getElementById('__guihand_cockpit_aim__');
        if (prev) prev.remove();
        if (window.__guihandCockpitAimTimer) {
          clearTimeout(window.__guihandCockpitAimTimer);
        }
        let el = null;
        if (sel) {
          try { el = document.querySelector(sel); } catch {}
        }
        if (!el && needle) {
          const low = needle.trim().toLowerCase();
          const candidates = Array.from(
            document.querySelectorAll('button, a, input, textarea, select, [role="button"], label, span')
          );
          el = candidates.find((node) => {
            const r = node.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const txt = (node.innerText || node.value || node.getAttribute('aria-label') || '').trim().toLowerCase();
            return txt === low || (low.length >= 2 && txt.includes(low));
          }) || null;
        }
        if (!el) return { success: true, found: false };

        let rect = el.getBoundingClientRect();
        if (rect.top < 0 || rect.bottom > window.innerHeight) {
          try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {}
          rect = el.getBoundingClientRect();
        }
        const color =
          toneKind === 'warn' ? '#fbbf24' : toneKind === 'ok' ? '#34d399' : '#38bdf8';
        const root = document.createElement('div');
        root.id = '__guihand_cockpit_aim__';
        const pad = 5;
        Object.assign(root.style, {
          position: 'fixed',
          left: `${Math.max(0, Math.round(rect.left - pad))}px`,
          top: `${Math.max(0, Math.round(rect.top - pad))}px`,
          width: `${Math.max(12, Math.round(rect.width + pad * 2))}px`,
          height: `${Math.max(12, Math.round(rect.height + pad * 2))}px`,
          border: `2.5px solid ${color}`,
          borderRadius: '8px',
          boxShadow: `0 0 0 2px rgba(15,23,42,0.85), 0 0 18px ${color}66`,
          pointerEvents: 'none',
          zIndex: '2147483647',
          boxSizing: 'border-box',
        });
        if (badgeLabel) {
          const pill = document.createElement('div');
          pill.textContent = badgeLabel;
          Object.assign(pill.style, {
            position: 'absolute',
            left: '-2px',
            top: rect.top > 30 ? '-27px' : `${Math.round(rect.height + pad * 2 + 4)}px`,
            background: 'rgba(15, 23, 42, 0.94)',
            color,
            border: `1.5px solid ${color}`,
            borderRadius: '6px',
            padding: '2px 8px',
            fontSize: '12px',
            fontWeight: '600',
            fontFamily: 'system-ui, -apple-system, sans-serif',
            whiteSpace: 'nowrap',
            pointerEvents: 'none',
          });
          root.appendChild(pill);
        }
        (document.documentElement || document.body).appendChild(root);
        window.__guihandCockpitAimTimer = setTimeout(() => {
          root.remove();
        }, ttl);
        return {
          success: true,
          found: true,
          rect: {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          },
        };
      },
    });
    return results && results[0] ? results[0].result : { success: true, found: false };
  }

  if (action === 'clear_highlight') {
    const targetTabId = await resolveTabId(data.tabId);
    await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => {
        const prev = document.getElementById('__guihand_cockpit_aim__');
        if (prev) prev.remove();
        if (window.__guihandCockpitAimTimer) clearTimeout(window.__guihandCockpitAimTimer);
        return { success: true };
      },
    }).catch(() => {});
    return { success: true };
  }

  // 6.14 内存自愈与全局上下文清理
  if (action === 'cleanup_context') {
    let closedCount = 0;
    for (const [tId] of tabWatchdogs) {
      try {
        if (attachedTabs.has(tId)) await detachCDP(tId).catch(() => {});
        await chrome.tabs.remove(tId);
        closedCount++;
      } catch (e) {}
    }
    tabWatchdogs.clear();
    console.log(`[GuiHand Background] 上下文清理完成，共回收 ${closedCount} 个后台任务标签页。`);
    return { success: true, closedCount };
  }

  // 6.14.5 视频防暂停检测与自动恢复播放 (支持指定 tabId)
  if (action === 'keep_video_playing') {
    const targetTabId = await resolveTabId(data.tabId);
    refreshTabWatchdog(targetTabId);
    const results = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: async () => {
        const video = document.querySelector('video');
        let modalFound = false;
        let clickedConfirm = false;
        let clickedPlay = false;

        // 1. 检测并关闭“检测到您已离开”等弹窗
        const allEls = Array.from(document.querySelectorAll('button, a, div, span'));
        const hasLeaveWarning = (document.body.innerText || '').includes('检测到您已离开');
        if (hasLeaveWarning) {
          modalFound = true;
          const confirmBtns = allEls.filter(el =>
            el.offsetHeight > 0 && el.offsetWidth > 0 && (el.innerText || '').trim() === '确定'
          );
          const confirmBtn = confirmBtns[confirmBtns.length - 1];
          if (confirmBtn) {
            confirmBtn.click();
            clickedConfirm = true;
          }
        }

        // 2. 如果视频处于暂停且未播放完毕，尝试恢复播放
        let playError = null;
        if (video && video.paused && !video.ended) {
          try {
            await video.play();
            clickedPlay = true;
          } catch (err) {
            playError = err.message;
            // 若因未静音被浏览器拦截，静音后重试
            try {
              video.muted = true;
              await video.play();
              clickedPlay = true;
            } catch (err2) {
              playError = err2.message;
            }
          }
          if (video.paused) {
            const playBtns = allEls.filter(el =>
              el.offsetHeight > 0 && el.offsetWidth > 0 && (el.innerText || '').trim() === '播放'
            );
            const playBtn = playBtns[playBtns.length - 1];
            if (playBtn) {
              playBtn.click();
              clickedPlay = true;
            }
          }
        }

        return {
          hasVideo: !!video,
          paused: video ? video.paused : null,
          ended: video ? video.ended : null,
          currentTime: video ? Math.round(video.currentTime) : null,
          duration: video ? Math.round(video.duration || 0) : null,
          visibilityState: document.visibilityState,
          hidden: document.hidden,
          hasFocus: document.hasFocus(),
          modalFound,
          clickedConfirm,
          clickedPlay,
          playError
        };
      }
    });
    return results && results[0] ? results[0].result : null;
  }

  throw new Error(`[Background] 未知操作指令: ${action}`);
}

// --------------------------------------------------------------------------
// 7. Service Worker 通信长连接下沉 (独立于 Sidepanel，支持 7x24h 纯后台自动化)
// --------------------------------------------------------------------------
const SERVER_URLS = ['ws://127.0.0.1:3010', 'ws://localhost:3010'];
const BRIDGE_TOKEN_KEY = 'guihand_bridge_token';
const BRIDGE_AUTH_STATE_KEY = 'guihand_bridge_auth';
let bgWs = null;
let bgCandidateIdx = 0;
let bgReconnectTimer = null;
let bgHeartbeatTimer = null;
let bgAuthed = false;

async function getBridgeToken() {
  try {
    const stored = await chrome.storage.local.get(BRIDGE_TOKEN_KEY);
    return String(stored[BRIDGE_TOKEN_KEY] || '').trim();
  } catch {
    return '';
  }
}

function setBridgeAuthState(state) {
  try {
    chrome.storage.local.set({ [BRIDGE_AUTH_STATE_KEY]: state });
  } catch {}
}

// 配对令牌变化时立即用新令牌重连
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[BRIDGE_TOKEN_KEY]) return;
  try {
    if (bgWs) bgWs.close();
  } catch {}
  bgWs = null;
  connectBridgeWebSocket();
});

async function connectBridgeWebSocket() {
  // 原生通道已建立时不再连接 127.0.0.1:3010，避免端口抢占者接收指令
  if (nativeActive) return;
  if (bgWs && (bgWs.readyState === WebSocket.OPEN || bgWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const token = await getBridgeToken();
  if (!token) {
    // 未配对：不连接本地 Bridge，等待用户在侧边栏粘贴配对令牌
    setBridgeAuthState('missing');
    startBgReconnect();
    return;
  }
  if (bgWs && (bgWs.readyState === WebSocket.OPEN || bgWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const url = SERVER_URLS[bgCandidateIdx % SERVER_URLS.length];
  try {
    bgWs = new WebSocket(url);
    bgAuthed = false;

    bgWs.onopen = () => {
      console.log(`[GuiHand Background] 已连接本地 Bridge，正在认证: ${url}`);
      bgWs.send(JSON.stringify({ type: 'hello', role: 'background', token }));
      if (bgReconnectTimer) {
        clearInterval(bgReconnectTimer);
        bgReconnectTimer = null;
      }
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      // 10s 心跳保活，防止 MV3 Service Worker 意外休眠
      bgHeartbeatTimer = setInterval(() => {
        if (bgWs && bgWs.readyState === WebSocket.OPEN) {
          bgWs.send(JSON.stringify({ type: 'ping' }));
        }
      }, 10000);
    };

    bgWs.onmessage = async (event) => {
      try {
        const payload = JSON.parse(event.data);
        if (payload && payload.type === 'auth_ok') {
          bgAuthed = true;
          setBridgeAuthState('ok');
          return;
        }
        if (payload && payload.type === 'auth_error') {
          bgAuthed = false;
          setBridgeAuthState('invalid');
          console.warn('[GuiHand Background] 配对令牌无效，请在侧边栏重新粘贴 (npx guihand --pair-token)');
          return;
        }
        // 仅在认证成功后执行 Bridge 下发的指令
        if (!bgAuthed) return;
        const { id, action, data, tabId, sessionId } = payload;
        if (!action) return;

        const mergedData = { ...(data || {}) };
        if (tabId !== undefined && mergedData.tabId === undefined) mergedData.tabId = tabId;
        if (sessionId !== undefined && mergedData.sessionId === undefined) mergedData.sessionId = sessionId;

        try {
          const res = await handleRemoteAction(action, mergedData);
          bgWs.send(JSON.stringify({ id, type: 'response', data: res }));
        } catch (actErr) {
          bgWs.send(JSON.stringify({ id, type: 'response', error: actErr.message }));
        }
      } catch (err) {
        console.error('[GuiHand Background] 处理 Bridge 消息异常:', err);
      }
    };

    bgWs.onclose = () => {
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      startBgReconnect();
    };

    bgWs.onerror = () => {
      if (bgHeartbeatTimer) clearInterval(bgHeartbeatTimer);
      startBgReconnect();
    };
  } catch (e) {
    startBgReconnect();
  }
}

function startBgReconnect() {
  if (bgReconnectTimer || nativeActive) return;
  bgReconnectTimer = setInterval(() => {
    if (nativeActive) {
      clearInterval(bgReconnectTimer);
      bgReconnectTimer = null;
      return;
    }
    if (!bgWs || bgWs.readyState === WebSocket.CLOSED) {
      bgCandidateIdx++;
      connectBridgeWebSocket();
    }
  }, 4000);
}

// --------------------------------------------------------------------------
// 8. Native Messaging 原生通道 (推荐)：由 Chrome 拉起本机 Host，
//    仅清单 allowed_origins 中的扩展 ID 可连接，无需配对令牌、不占用 TCP 端口。
// --------------------------------------------------------------------------
const NATIVE_HOST_NAME = 'com.guihand.bridge';
const NATIVE_STATE_KEY = 'guihand_native_state';
let nativePort = null;
let nativeActive = false;
let nativeRetryTimer = null;

function setNativeState(state) {
  try {
    chrome.storage.local.set({ [NATIVE_STATE_KEY]: { ...state, at: Date.now() } });
  } catch {}
}

function scheduleNativeRetry(ms) {
  if (nativeRetryTimer) clearTimeout(nativeRetryTimer);
  nativeRetryTimer = setTimeout(() => {
    nativeRetryTimer = null;
    connectNativeHost();
  }, ms);
}

function connectNativeHost() {
  if (nativePort) return;
  let port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (e) {
    setNativeState({ state: 'missing', error: String(e && e.message || e) });
    scheduleNativeRetry(60000);
    return;
  }
  nativePort = port;

  port.onMessage.addListener(async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'host_status') {
      nativeActive = true;
      setNativeState({ state: msg.listening ? 'connected' : 'busy', clients: msg.clients || 0, error: msg.error || '' });
      // 原生通道可用：关闭 WebSocket 兜底连接
      if (bgReconnectTimer) {
        clearInterval(bgReconnectTimer);
        bgReconnectTimer = null;
      }
      if (bgWs) {
        try { bgWs.close(); } catch {}
        bgWs = null;
      }
      return;
    }
    if (msg.type === 'pong' || !msg.action) return;

    const { id, action, data, tabId, sessionId } = msg;
    const mergedData = { ...(data || {}) };
    if (tabId !== undefined && mergedData.tabId === undefined) mergedData.tabId = tabId;
    if (sessionId !== undefined && mergedData.sessionId === undefined) mergedData.sessionId = sessionId;
    let reply;
    try {
      const res = await handleRemoteAction(action, mergedData);
      reply = { id, type: 'response', data: res };
    } catch (actErr) {
      reply = { id, type: 'response', error: actErr.message };
    }
    try {
      port.postMessage(reply);
    } catch (e) {
      console.error('[GuiHand Background] 原生通道回传失败:', e);
    }
  });

  port.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError ? chrome.runtime.lastError.message : '';
    const wasActive = nativeActive;
    nativePort = null;
    nativeActive = false;
    const missing = /not found|forbidden|not allowed/i.test(err || '');
    setNativeState({ state: missing ? 'missing' : 'error', error: err || 'disconnected' });
    // 原生 Host 未安装或异常时，回退到令牌保护的 WebSocket
    connectBridgeWebSocket();
    scheduleNativeRetry(missing ? 60000 : wasActive ? 2000 : 10000);
  });

  try {
    port.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
  } catch {}
}

// 扩展初始化：优先原生通道，WebSocket 作为兜底
try {
  connectNativeHost();
} catch (e) {}
try {
  setTimeout(() => connectBridgeWebSocket(), 1500);
} catch (e) {}
