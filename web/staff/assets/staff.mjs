// Staff reads plus explicitly gated synthetic staff operations. Secrets stay in memory.
import { callLabMetadata, createStaffCall } from './staff-call.mjs';
import { canApplyOperation, operationLabResponse, operationLabMetadata } from './staff-operation-contract.mjs';
import { createStaffOperationUI } from './staff-operation-ui.mjs';
const POLL_INTERVAL = 5_000;
const REQUEST_TIMEOUT = 15_000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 100;
// UI sheets are projections of two API sources, never separate queues.
const SHEETS = [
  { key: "active", prefix: "active", source: "active", statuses: ["waiting", "called"] },
  { key: "absent", prefix: "absent", source: "active", statuses: ["absent"] },
  { key: "recently_seated", prefix: "recent", source: "recently_seated", statuses: ["seated"] },
];
const LAB_LABELS = { call: "呼出", "call,absent": "呼出・不在", seat: "案内完了" };
const ACTION_LABELS = { call: "呼出", absent: "不在", return: "復帰", seat: "案内完了", cancel: "受付取消", seating_correction: "誤案内訂正" };
// Left swipe (#25): one 96px button per executable action; thresholds in CSS px and ms.
const SWIPE_ACTION_WIDTH = 96, SWIPE_SLOP = 10, SWIPE_LONG_PRESS = 1200, SWIPE_OVERSHOOT = 32;
const SWIPE_SAMPLE_MS = 80, SWIPE_FLICK_SPEED = .35, SWIPE_FLICK_DISTANCE = 24, CLICK_SUPPRESS_MS = 500;
const LABELS = { waiting: "待機中", called: "呼出中", absent: "不在", seated: "案内済み", cancelled: "取消済み" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const integer = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const timestamp = value => typeof value === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));

class ReadError extends Error {
  constructor(code, status = null) { super(code); this.code = code; this.status = status; }
}

function validSession(value) {
  return value?.authenticated === true && typeof value.csrf_token === "string" && value.csrf_token.length > 0
    && integer(value.expires_in_seconds, 1) && value.expires_in_seconds <= 3600
    && integer(value.idle_timeout_seconds, 1) && value.idle_timeout_seconds <= 900;
}

function validMetadata(value) {
  return value && [1, 2].includes(value.schema_version) && typeof value.view_version === "string" && value.view_version.length > 0
    && ["legacy", "revision_required"].includes(value.staff_write_mode)
    && typeof value.write_enabled === "boolean" && typeof value.seat_corrections_enabled === "boolean"
    && (value.schema_version === 1 ? value.database_id === null && value.write_epoch === null
      : typeof value.database_id === "string" && typeof value.write_epoch === "string");
}

function validRow(row) {
  const event = row?.valid_seating_event;
  return row && typeof row.id === "string" && UUID.test(row.id) && typeof row.display_number === "string"
    && row.display_number.length > 0 && integer(row.reception_order, 1) && timestamp(row.received_at)
    && integer(row.adults) && integer(row.children) && integer(row.total_people, 1)
    && row.total_people === row.adults + row.children && row.total_people <= 100
    && Object.hasOwn(LABELS, row.status) && (row.revision === null || integer(row.revision))
    && (row.actual_wait_minutes === null || typeof row.actual_wait_minutes === "number"
      && Number.isFinite(row.actual_wait_minutes) && row.actual_wait_minutes >= 0)
    && (event === null || event && integer(event.event_id, 1)
      && ["waiting", "called", "absent"].includes(event.from_status) && event.to_status === "seated"
      && timestamp(event.occurred_at) && typeof event.correctable === "boolean");
}

// Compare the displayed contract, independently of JSON property order. The
// global view version may advance for a different reception without changing
// this reception's read-only interaction target.
function rowSignature(row) {
  const seat = row.valid_seating_event;
  return JSON.stringify([
    ...["id", "display_number", "reception_order", "received_at", "adults", "children", "total_people",
      "status", "called_at", "seated_at", "cancelled_at", "actual_wait_minutes", "revision"].map(key => row[key]),
    Array.isArray(row.allowed_actions) ? [...new Set(row.allowed_actions.filter(action => typeof action === "string"))].sort() : null,
    seat === null ? null : [seat.event_id, seat.from_status, seat.to_status, seat.occurred_at, seat.correctable],
  ]);
}

function metadataSignature(value) {
  return JSON.stringify([value.schema_version, value.database_id, value.write_epoch, value.staff_write_mode,
    value.seat_corrections_enabled, value.write_enabled, value.disabled_reason]);
}

function numberText(value) {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d+)$/.exec(value);
  return match ? `${match[1]}/${match[2]}/${match[3]} · ${match[4]}番` : value;
}

function timeText(value) {
  return timestamp(value) ? new Date(value).toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }) : "—";
}

export function createStaffApp({ document: doc, fetchImpl, window: env = globalThis, now = () => Date.now() }) {
  const get = id => doc.getElementById(id);
  const page = doc.body.dataset.staffPage;
  const fetcher = fetchImpl ?? env.fetch.bind(env);
  const secureOrigin = () => env.location.protocol === "https:" && env.location.hostname === "staff.localhost";
  let started = false, paused = false, needsLogin = false, authenticated = false;
  let loginBusy = false, logoutBusy = false, logoutPending = false;
  let csrf = "", logoutCsrf = "", absoluteDeadline = null;
  let authVersion = 0, refreshVersion = 0, detailVersion = 0;
  let pollTimer = null, expiryTimer = null;
  let displayedVersion = null, displayedMetadata = null, detailTarget = null;
  let selectedTab = "active", menuEntry = null, gesture = null, swipeEntry = null;
  let detailReturnTarget = null;
  let callUI = null, enabledActions = null, uiKind = null;
  // R1/R2: clicks are ignored per press, not for a time after any press. A press
  // that swiped, moved without being a tap, or closed the open row from outside
  // is spent: its click, up to 500ms after its own release, is ignored. A new
  // press or another finger is never affected.
  const spentPresses = new Map(); // pointerId -> release deadline (Infinity while still pressed)
  let lastReleased = null;
  const pointers = new Set(), rowNodes = new Map(), scrollPositions = Object.fromEntries(SHEETS.map(sheet => [sheet.key, 0]));
  const controllers = new Map();
  function spendPress(pointerId, pressed = pointers.has(pointerId)) {
    if (Number.isInteger(pointerId)) spentPresses.set(pointerId, pressed ? Infinity : now() + CLICK_SUPPRESS_MS);
  }
  const text = (id, value) => { if (get(id) && get(id).textContent !== value) get(id).textContent = value; };
  const hidden = (id, value) => { if (get(id) && get(id).hidden !== value) get(id).hidden = value; };
  const disabled = (id, value) => { if (get(id) && get(id).disabled !== value) get(id).disabled = value; };
  const message = (value, login = false) => {
    if (value && !login) callUI?.clearSuccess();
    const id = login ? "login-message" : "status-message";
    text(id, value); hidden(id, !value);
    if (!login) hidden("updated-at", Boolean(value));
  };

  function canBrowse() {
    return started && authenticated && !paused && !needsLogin && !logoutPending
      && displayedVersion !== null && !get("staff-view")?.hidden && get("staff-view")?.dataset.state === "current";
  }

  function closeMenu({ restoreFocus = false } = {}) {
    const previous = menuEntry;
    menuEntry = null;
    if (previous) {
      previous.trigger.setAttribute("aria-expanded", "false");
      previous.item.dataset.menuOpen = "false";
    }
    hidden("row-menu", true);
    text("row-menu-title", "受付メニュー"); text("row-menu-status", "");
    get("row-menu-items")?.replaceChildren();
    if (restoreFocus && previous && canBrowse() && rowNodes.get(previous.key) === previous) previous.trigger.focus();
  }

  // Return one row to its closed position and remove its action area, so a
  // hidden button can never stay focusable or clickable.
  function collapseRow(entry) {
    for (const control of entry.covered ?? []) control.inert = false;
    entry.covered = [];
    delete entry.item.dataset.swipe;
    for (const name of ["--row-offset", "--row-actions-width", "--row-actions-right"]) entry.item.style.removeProperty(name);
    const focused = entry.actions?.contains(doc.activeElement);
    entry.actions?.parentElement?.removeChild(entry.actions);
    entry.actions = null; entry.swipeActions = null;
    return focused;
  }

  // Cancels any gesture as well: a dragged row has no committed state to keep.
  function closeRowActions({ restoreFocus = false } = {}) {
    const previous = swipeEntry;
    if (gesture?.moved) spendPress(gesture.pointerId);
    gesture = null; swipeEntry = null;
    if (!previous) return;
    const focused = collapseRow(previous);
    if ((restoreFocus || focused) && canBrowse() && rowNodes.get(previous.key) === previous) previous.trigger.focus({ preventScroll: true });
  }

  function closeInteractions() { closeMenu(); closeRowActions(); }

  // The "⋯" menu lists every known server action; executableActions is the
  // subset this origin may start now. Both the menu and the swipe use them.
  function menuActions(row) {
    const actions = Array.isArray(row.allowed_actions)
      ? [...new Set(row.allowed_actions)].filter(action => typeof action === "string" && Object.hasOwn(ACTION_LABELS, action)) : [];
    return enabledActions === "seat" ? actions.filter(action => action === "seat" && canApplyOperation(action, row)) : actions;
  }

  function executableActions(row) {
    if (!enabledActions || !callUI) return [];
    const enabled = enabledActions.split(",");
    return menuActions(row).filter(action => enabled.includes(action) && callUI.canStart(row, action));
  }

  function applyTabs() {
    for (const { key, prefix } of SHEETS) {
      get(`${prefix}-tab`)?.setAttribute("aria-selected", String(selectedTab === key));
      get(`${prefix}-tab`)?.setAttribute("tabindex", selectedTab === key ? "0" : "-1");
      hidden(`${prefix}-panel`, selectedTab !== key);
    }
  }

  function selectTab(view, { focus = false } = {}) {
    const sheet = SHEETS.find(item => item.key === view);
    if (!canBrowse() || !sheet) return false;
    closeInteractions(); closeDetail();
    const scroll = get("reception-scroll");
    if (scroll) scrollPositions[selectedTab] = scroll.scrollTop;
    selectedTab = view; applyTabs();
    if (scroll) scroll.scrollTop = scrollPositions[view];
    if (focus) get(`${sheet.prefix}-tab`)?.focus();
    return true;
  }

  function openMenu(entry) {
    if (!canBrowse() || entry.view !== selectedTab || rowNodes.get(entry.key) !== entry) return false;
    closeInteractions(); closeDetail();
    menuEntry = entry;
    entry.trigger.setAttribute("aria-expanded", "true"); entry.item.dataset.menuOpen = "true";
    text("row-menu-title", `${numberText(entry.row.display_number)}のメニュー`);
    text("row-menu-status", `現在状態：${LABELS[entry.row.status]} · 大人 ${entry.row.adults}名 · 子供 ${entry.row.children}名`);
    const listed = menuActions(entry.row), executable = executableActions(entry.row);
    get("row-menu-items").replaceChildren(...(listed.length ? listed.map(action => {
      const item = element("li");
      if (executable.includes(action)) {
        const button = element("button", ACTION_LABELS[action], "primary"); button.type = "button";
        button.setAttribute("aria-describedby", "row-menu-title row-menu-status row-menu-note");
        button.addEventListener("click", () => {
          if (rowNodes.get(entry.key) !== entry || entry.view !== selectedTab) return;
          closeMenu(); entry.trigger.focus({ preventScroll: true });
          void callUI.execute(entry.row, action);
        });
        item.append(button);
      } else item.textContent = enabledActions === "seat" ? "案内完了（現在は実行不可）" : `${ACTION_LABELS[action]}（未接続・実行不可）`;
      return item;
    }) : [element("li", "この受付に利用可能な操作項目はありません。") ]));
    text("row-menu-note", enabledActions === "seat" ? "お客様をご案内するタイミングで「案内完了」を押してください。" : enabledActions ? `合成ラボ限定です。${LAB_LABELS[enabledActions]}を選ぶと実行します。`
      : "閲覧専用プレビューです。ここから操作は実行できません。");
    hidden("row-menu", false); get("row-menu").focus();
    return true;
  }

  function swipeable(entry) {
    return canBrowse() && entry.view === selectedTab && rowNodes.get(entry.key) === entry;
  }

  // Buttons exist only while a row is dragged or open. Pressing one is the
  // only way to start an operation, through the same callUI.execute as "⋯".
  function renderRowActions(entry, actions) {
    const group = element("div", undefined, "row-actions");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", `${numberText(entry.row.display_number)}の操作`);
    const ticket = /^\d{8}-(\d+)$/.exec(entry.row.display_number);
    for (const action of actions) {
      const button = element("button", undefined, "row-action");
      button.type = "button"; button.dataset.action = action;
      button.setAttribute("aria-label", `${numberText(entry.row.display_number)}の${ACTION_LABELS[action]}`);
      button.append(element("span", ACTION_LABELS[action], "row-action-label"),
        element("span", ticket ? `${ticket[1]}番` : entry.row.display_number, "row-action-number"));
      button.addEventListener("click", () => {
        if (swipeEntry !== entry || entry.actions !== group || entry.item.dataset.swipe !== "open" || !swipeable(entry)) return;
        closeRowActions(); entry.trigger.focus({ preventScroll: true });
        void callUI.execute(entry.row, action);
      });
      group.append(button);
    }
    return group;
  }

  // Phone widths scroll horizontally: anchor the buttons to the visible right edge.
  function visibleRightInset(entry) {
    const scroll = get("reception-scroll");
    const inset = entry.item.clientWidth - ((scroll?.scrollLeft ?? 0) + (scroll?.clientWidth ?? 0));
    return Number.isFinite(inset) && scroll?.clientWidth > 0 ? Math.max(0, inset) : 0;
  }

  function startDrag(entry, actions) {
    if (swipeEntry && swipeEntry !== entry) collapseRow(swipeEntry);
    closeMenu();
    swipeEntry = entry;
    if (!entry.actions) {
      const right = visibleRightInset(entry);
      entry.swipeActions = actions; entry.actions = renderRowActions(entry, actions);
      entry.item.style.setProperty("--row-actions-width", `${actions.length * SWIPE_ACTION_WIDTH}px`);
      entry.item.style.setProperty("--row-actions-right", `${right}px`);
      // R6: past the visible right edge the surface is clipped (CSS) under the
      // buttons; its controls there must not take focus until the row closes.
      entry.covered = right > 0 ? [entry.button, entry.trigger].filter(control => Number.isFinite(control.offsetLeft)
        && Number.isFinite(control.offsetWidth) && control.offsetLeft + control.offsetWidth > entry.item.clientWidth - right) : [];
      for (const control of entry.covered) control.inert = true;
      entry.item.append(entry.actions);
    }
    entry.actions.inert = true;
    entry.item.dataset.swipe = "dragging";
    try { entry.item.setPointerCapture?.(gesture.pointerId); } catch { /* capture is optional */ }
  }

  function settleOpen(entry) {
    swipeEntry = entry;
    entry.item.dataset.swipe = "open";
    entry.item.style.removeProperty("--row-offset");
    entry.actions.inert = false;
  }

  // Applies a pointer position to the current gesture. Returns false once the
  // gesture is abandoned (vertical, rightward on a closed row, long press, no action).
  function trackGesture(event) {
    const current = gesture, entry = current.entry;
    const dx = event.clientX - current.x, dy = event.clientY - current.y;
    if (current.state === "pending") {
      if (Math.abs(dx) < SWIPE_SLOP && Math.abs(dy) < SWIPE_SLOP) return true;
      // Past 10px this press is no longer a tap, even when it never becomes a swipe (R2).
      current.moved = true;
      if (now() - current.startedAt >= SWIPE_LONG_PRESS
          || Math.abs(dy) >= SWIPE_SLOP && Math.abs(dy) > Math.abs(dx) / 1.5) { spendPress(current.pointerId); gesture = null; return false; }
      if (Math.abs(dx) < SWIPE_SLOP || Math.abs(dx) < Math.abs(dy) * 1.5) return true;
      if (!current.open) {
        const actions = dx < 0 && swipeable(entry) ? executableActions(entry.row) : [];
        if (!actions.length) { spendPress(current.pointerId); gesture = null; return false; }
        startDrag(entry, actions);
      } else if (swipeable(entry)) startDrag(entry, entry.swipeActions);
      else { closeRowActions(); return false; }
      current.state = "dragging"; current.width = entry.swipeActions.length * SWIPE_ACTION_WIDTH;
    }
    // R4: a drag that turns vertical is handed back to scrolling, from where it started.
    if (Math.abs(dy) >= SWIPE_SLOP && Math.abs(dy) > Math.abs(dx) / 1.5) { abandonGesture(); return false; }
    // No time limit once dragging. Rightward stops at closed; leftward resists past the buttons.
    let offset = Math.min(0, current.base + dx);
    if (offset < -current.width) offset = Math.max(-(current.width + SWIPE_OVERSHOOT), -current.width + (offset + current.width) * .25);
    current.offset = offset; current.dx = dx;
    const time = now();
    current.samples = [...current.samples.filter(sample => time - sample.time <= SWIPE_SAMPLE_MS), { time, x: event.clientX }];
    entry.item.style.setProperty("--row-offset", `${offset}px`);
    return true;
  }

  function finishGesture(event) {
    const completed = gesture, entry = completed.entry;
    if (!trackGesture(event)) return;
    gesture = null;
    if (completed.state === "pending") {
      // A tap on the open row's own surface closes it instead of opening details.
      if (completed.open || completed.moved) spendPress(completed.pointerId, false);
      if (completed.open) closeRowActions();
      return;
    }
    spendPress(completed.pointerId, false);
    const first = completed.samples[0], last = completed.samples.at(-1), elapsed = last.time - first.time;
    const velocity = elapsed > 0 ? (last.x - first.x) / elapsed : 0;
    const open = completed.open
      ? !(completed.offset >= -.6 * completed.width || velocity >= SWIPE_FLICK_SPEED && completed.dx >= SWIPE_FLICK_DISTANCE)
      : completed.offset <= -.4 * completed.width || velocity <= -SWIPE_FLICK_SPEED && completed.dx <= -SWIPE_FLICK_DISTANCE;
    // Re-check just before showing buttons: an operation may have started meanwhile.
    const actions = open && swipeable(entry) ? executableActions(entry.row) : [];
    if (actions.length && actions.join() === entry.swipeActions?.join()) settleOpen(entry);
    else closeRowActions();
  }

  // pointercancel, lost capture or leaving mid-gesture restore the state before the gesture.
  function abandonGesture() {
    const abandoned = gesture; gesture = null;
    if (abandoned?.moved) spendPress(abandoned.pointerId);
    if (abandoned?.state !== "dragging") return;
    if (abandoned.open && swipeEntry === abandoned.entry && swipeable(abandoned.entry)) settleOpen(abandoned.entry);
    else if (swipeEntry === abandoned.entry) closeRowActions();
  }

  function bindRowGestures(entry) {
    entry.item.addEventListener("pointerdown", event => {
      if (!swipeable(entry) || !["touch", "pen"].includes(event.pointerType)
          || event.isPrimary === false || event.button !== 0 || !Number.isInteger(event.pointerId)
          || pointers.size > 1 || entry.trigger.contains(event.target) || entry.actions?.contains(event.target)) return;
      const open = swipeEntry === entry && entry.item.dataset.swipe === "open";
      gesture = { entry, pointerId: event.pointerId, x: event.clientX, y: event.clientY, startedAt: now(),
        state: "pending", open, moved: false, base: open ? -entry.swipeActions.length * SWIPE_ACTION_WIDTH : 0, width: 0, offset: 0, dx: 0,
        // R8: the press itself is the first speed sample, so a flick reported by one move still counts.
        samples: [{ time: now(), x: event.clientX }] };
    });
    entry.item.addEventListener("pointermove", event => {
      if (gesture?.entry === entry && gesture.pointerId === event.pointerId) trackGesture(event);
    });
    entry.item.addEventListener("pointerup", event => {
      if (gesture?.entry === entry && gesture.pointerId === event.pointerId) finishGesture(event);
    });
    // After pointerup has settled the row, a late lostpointercapture finds no gesture and changes nothing.
    // Capturing on the row moves touch's implicit capture off a child; only the row's own loss counts.
    for (const type of ["pointercancel", "lostpointercapture", "pointerleave"]) {
      entry.item.addEventListener(type, event => {
        if (type !== "pointercancel" && event.target !== entry.item) return;
        if (gesture?.entry === entry && gesture.pointerId === event.pointerId) abandonGesture();
      });
    }
  }

  function closeDetail({ restoreFocus = false } = {}) {
    const target = detailReturnTarget; detailReturnTarget = null;
    detailTarget = null;
    detailVersion += 1;
    hidden("detail-view", true);
    text("detail-title", "受付詳細");
    get("detail-content")?.replaceChildren();
    if (restoreFocus && target && canBrowse() && [...rowNodes.values()].some(entry => entry.button === target)) target.focus();
  }

  function clearData() {
    enabledActions = null;
    callUI?.suspend();
    closeInteractions(); pointers.clear(); rowNodes.clear(); selectedTab = "active"; applyTabs();
    if (get("reception-scroll")) get("reception-scroll").scrollTop = 0;
    displayedVersion = null; displayedMetadata = null;
    for (const { key, prefix } of SHEETS) {
      scrollPositions[key] = 0;
      disabled(`${prefix}-tab`, true); text(`${prefix}-tab-count`, "—");
      get(`${prefix}-list`)?.replaceChildren(); hidden(`${prefix}-empty`, true);
    }
    for (const id of ["waiting-count", "called-count"]) text(id, "—");
    text("unseated-count", "—");
    text("updated-at", "最新情報は取得できていません");
    closeDetail();
  }

  function abortReads({ preserveInteraction = false } = {}) {
    if (!preserveInteraction) { closeInteractions(); pointers.clear(); }
    refreshVersion += 1;
    if (!preserveInteraction) detailVersion += 1;
    for (const [controller, purpose] of controllers) {
      if (!preserveInteraction || purpose !== "detail") controller.abort();
    }
    env.clearTimeout(pollTimer); pollTimer = null;
  }

  function lockData(value, { expired = false } = {}) {
    authVersion += 1;
    authenticated = false; csrf = "";
    callUI?.expireAuthentication?.();
    abortReads(); clearData(); hidden("staff-view", true);
    disabled("logout-button", !logoutPending);
    disabled("refresh-button", expired || logoutPending);
    if (expired) needsLogin = true;
    message(value, page === "login");
  }

  async function request(path, { method = "GET", headers = {}, purpose = "refresh", proof } = {}) {
    if (!secureOrigin()) throw new ReadError("insecure");
    const authentication = authVersion;
    const controller = new env.AbortController();
    controllers.set(controller, purpose);
    let timeout, abortHandler;
    try {
      const interrupted = new Promise((_, reject) => {
        abortHandler = () => reject(new ReadError("cancelled"));
        controller.signal.addEventListener("abort", abortHandler, { once: true });
        timeout = env.setTimeout(() => { reject(new ReadError("network")); controller.abort(); }, REQUEST_TIMEOUT);
      });
      const response = await Promise.race([fetcher(path, {
        method, credentials: "same-origin", mode: "same-origin", cache: "no-store", redirect: "error",
        referrerPolicy: "no-referrer", signal: controller.signal, headers: { Accept: "application/json", ...headers },
      }), interrupted]);
      hidden("synthetic-preview", response.headers?.get("X-Omachi-Preview") !== "synthetic");
      if (proof && !operationLabResponse(response, proof.actions)) {
        proof.verified = false;
        if (enabledActions) {
          enabledActions = null; closeInteractions(); callUI?.suspend();
        }
      }
      if ([401, 403].includes(response.status)) {
        if (authentication === authVersion) callUI?.expireAuthentication?.();
        throw new ReadError("auth", response.status);
      }
      if (response.status === 409) throw new ReadError("conflict");
      if (response.status === 429) throw new ReadError("rate");
      if (!response.ok) throw new ReadError("network");
      // Keep the timeout active while receiving/parsing the response body too.
      return await Promise.race([response.json(), interrupted]);
    } catch (error) {
      throw error instanceof ReadError ? error : new ReadError("network");
    } finally {
      env.clearTimeout(timeout);
      controller.signal.removeEventListener("abort", abortHandler);
      controllers.delete(controller);
    }
  }

  function acceptSession(value, requestStarted) {
    if (!validSession(value)) throw new ReadError("auth");
    csrf = value.csrf_token; authenticated = true; needsLogin = false;
    absoluteDeadline = Math.min(absoluteDeadline ?? Infinity, requestStarted + value.expires_in_seconds * 1000);
    const expires = Math.min(absoluteDeadline, requestStarted + value.idle_timeout_seconds * 1000);
    if (expires <= now()) throw new ReadError("auth");
    env.clearTimeout(expiryTimer);
    expiryTimer = env.setTimeout(() => {
      lockData("セッションの期限が切れました。再ログインしてください。", { expired: true });
      env.location.replace("/staff/login");
    }, expires - now());
    disabled("logout-button", false);
  }

  function schedulePoll() {
    env.clearTimeout(pollTimer);
    if (started && !paused && !needsLogin && !logoutPending && page === "receptions") {
      pollTimer = env.setTimeout(() => { void refresh(); }, POLL_INTERVAL);
    }
  }

  async function allPages(view, current, proof) {
    let cursor = null, version = null, asOf = null, previousKey = null, metadata = null;
    const rows = [], cursors = new Set(), ids = new Set();
    for (let index = 0; index < MAX_PAGES; index += 1) {
      const params = new URLSearchParams({ view, limit: String(PAGE_LIMIT), hours: "24" });
      if (cursor !== null) params.set("cursor", cursor);
      const pageResult = await request("/staff/receptions?" + params.toString(), { proof });
      if (!current()) throw new ReadError("cancelled");
      if (!validMetadata(pageResult?.metadata) || pageResult.view !== view || !timestamp(pageResult.as_of)
          || !Array.isArray(pageResult.receptions) || pageResult.receptions.length > PAGE_LIMIT
          || typeof pageResult.has_more !== "boolean") throw new ReadError("invalid");
      const pageVersion = pageResult.metadata.view_version;
      version = version ?? pageVersion; asOf = asOf ?? pageResult.as_of;
      metadata = metadata ?? pageResult.metadata;
      if (version !== pageVersion || asOf !== pageResult.as_of
          || metadataSignature(metadata) !== metadataSignature(pageResult.metadata)) throw new ReadError("conflict");
      for (const row of pageResult.receptions) {
        if (!validRow(row) || ids.has(row.id)) throw new ReadError("invalid");
        const active = ["waiting", "called", "absent"].includes(row.status);
        if (view === "active" ? !active : row.status !== "seated" || row.valid_seating_event === null) throw new ReadError("invalid");
        const key = view === "active" ? row.reception_order : row.valid_seating_event.event_id;
        if (previousKey !== null && (view === "active" ? key <= previousKey : key >= previousKey)) throw new ReadError("invalid");
        previousKey = key; ids.add(row.id); rows.push(row);
      }
      if (!pageResult.has_more) {
        if (pageResult.next_cursor !== null) throw new ReadError("invalid");
        return { rows, version, metadata };
      }
      cursor = pageResult.next_cursor;
      if (pageResult.receptions.length === 0 || typeof cursor !== "string" || !cursor.length
          || cursor.length > 2048 || cursors.has(cursor)) throw new ReadError("invalid");
      cursors.add(cursor);
    }
    throw new ReadError("incomplete");
  }

  function element(tag, value, className) {
    const result = doc.createElement(tag);
    if (value !== undefined) result.textContent = value;
    if (className) result.className = className;
    return result;
  }

  function renderRows(sheet, rows) {
    const view = sheet.key;
    const list = get(`${sheet.prefix}-list`), retained = new Set(rows.map(row => `${view}:${row.id}`));
    for (const [key, entry] of rowNodes) {
      if (entry.view === view && !retained.has(key)) {
        list.removeChild(entry.item); rowNodes.delete(key);
      }
    }
    rows.forEach((row, index) => {
      const key = `${view}:${row.id}`, signature = rowSignature(row), previous = rowNodes.get(key);
      if (previous?.signature === signature) {
        if (list.children[index] !== previous.item) list.insertBefore(previous.item, list.children[index] ?? null);
        return;
      }
      const item = element("li", undefined, "reception-row");
      item.dataset.receptionId = row.id;
      const button = element("button", undefined, "ticket");
      const parts = /^(\d{4})(\d{2})(\d{2})-(\d+)$/.exec(row.display_number);
      if (parts) button.append(element("span", `${parts[4]}番`, "ticket-main"), element("span", `${parts[1]}/${parts[2]}/${parts[3]}`, "ticket-date"));
      else button.textContent = row.display_number;
      button.type = "button";
      button.setAttribute("aria-label", `${numberText(row.display_number)}の詳細を確認`);
      button.addEventListener("click", () => { void openDetail(row.id); });
      const time = element("span", undefined, "row-time");
      if (sheet.source === "recently_seated") time.append(element("span", `案内 ${timeText(row.valid_seating_event.occurred_at)}`));
      time.append(element("span", `受付 ${timeText(row.received_at)}`));
      const trigger = element("button", "⋯", "menu-toggle");
      trigger.type = "button";
      trigger.setAttribute("aria-label", `${numberText(row.display_number)}の受付メニュー`);
      trigger.setAttribute("aria-expanded", "false"); trigger.setAttribute("aria-controls", "row-menu");
      // The five cells move together on .row-surface; .row-actions is added beside it only while swiped.
      const surface = element("div", undefined, "row-surface");
      const entry = { key, view, row, signature, item, surface, button, trigger, actions: null, swipeActions: null };
      rowNodes.set(entry.key, entry);
      trigger.addEventListener("click", () => {
        if (menuEntry === entry) closeMenu({ restoreFocus: true }); else openMenu(entry);
      });
      bindRowGestures(entry);
      surface.append(button, time,
        element("span", `大人 ${row.adults}名 · 子供 ${row.children}名`, "row-party"),
        element("span", LABELS[row.status], `status-label ${row.status}`), trigger);
      item.append(surface);
      list.insertBefore(item, list.children[index] ?? null);
      if (previous) list.removeChild(previous.item);
    });
  }

  async function refresh() {
    if (!started || paused || logoutPending || needsLogin || page !== "receptions") return false;
    // A valid, previously verified read-only view remains usable while polling.
    // Failed/expired/inconsistent responses still erase it below. Never use this
    // preserved menu as authorization for a future write operation.
    const background = canBrowse();
    abortReads({ preserveInteraction: background });
    const version = refreshVersion, authentication = authVersion;
    const actions = { "8444": "call", "8445": "call,absent", "8446": "seat" }[env.location.port];
    const proof = { actions, verified: Boolean(actions) };
    const current = () => started && !paused && !logoutPending && version === refreshVersion && authentication === authVersion;
    if (!background) {
      disabled("refresh-button", true);
      for (const { prefix } of SHEETS) disabled(`${prefix}-tab`, true);
      if (get("staff-view")) get("staff-view").dataset.state = "loading";
      message("セッションと最新情報を確認しています…");
    }
    try {
      const began = now();
      const session = await request("/staff/session", { proof });
      if (!current()) return false;
      acceptSession(session, began);
      const active = await allPages("active", current, proof);
      const recent = await allPages("recently_seated", current, proof);
      if (!current()) return false;
      if (active.version !== recent.version
          || metadataSignature(active.metadata) !== metadataSignature(recent.metadata)) throw new ReadError("conflict");
      const activeIds = new Set(active.rows.map(row => row.id));
      if (recent.rows.some(row => activeIds.has(row.id))) throw new ReadError("invalid");
      const configurationChanged = displayedMetadata !== null
        && metadataSignature(displayedMetadata) !== metadataSignature(active.metadata);
      const sources = { active: active.rows, recently_seated: recent.rows };
      const sheets = SHEETS.map(sheet => ({ sheet, rows: sources[sheet.source].filter(row => sheet.statuses.includes(row.status)) }));
      const nextRows = new Map(sheets.flatMap(({ sheet, rows }) => rows.map(row => [`${sheet.key}:${row.id}`, row])));
      const unchanged = entry => entry && !configurationChanged
        && nextRows.has(entry.key) && rowSignature(nextRows.get(entry.key)) === entry.signature;
      const focusedRow = [...rowNodes.values()].find(entry => entry.item.contains(doc.activeElement));
      const restoreRowFocus = focusedRow && !unchanged(focusedRow)
        ? { key: focusedRow.key, part: focusedRow.trigger.contains(doc.activeElement) ? "trigger" : "button" } : null;
      if ((menuEntry && !unchanged(menuEntry)) || (gesture && !unchanged(gesture.entry))
          || (swipeEntry && !unchanged(swipeEntry))) closeInteractions();
      if (detailTarget && !unchanged(detailTarget)) closeDetail();
      const scroll = get("reception-scroll"), top = scroll?.scrollTop, left = scroll?.scrollLeft;
      for (const { sheet, rows } of sheets) {
        renderRows(sheet, rows);
        text(`${sheet.prefix}-tab-count`, String(rows.length)); hidden(`${sheet.prefix}-empty`, rows.length > 0);
      }
      if (restoreRowFocus) {
        const target = rowNodes.get(restoreRowFocus.key)?.[restoreRowFocus.part]
          ?? get(`${SHEETS.find(sheet => sheet.key === selectedTab).prefix}-tab`);
        target?.focus();
      }
      // Restore the position at COMMIT time, not the position at request start:
      // staff may have scrolled while the network request was in progress.
      if (scroll && scroll.scrollTop !== top) scroll.scrollTop = top;
      if (scroll && scroll.scrollLeft !== left) scroll.scrollLeft = left;
      if (scroll) scrollPositions[selectedTab] = scroll.scrollTop;
      displayedMetadata = active.metadata; displayedVersion = active.version;
      for (const status of ["waiting", "called"]) text(`${status}-count`, String(active.rows.filter(row => row.status === status).length));
      text("unseated-count", String(active.rows.length));
      hidden("staff-view", false);
      get("staff-view").dataset.state = "current";
      const validSettings = actions === "call" ? callLabMetadata : operationLabMetadata;
      const mode = proof.verified && validSettings(active.metadata) ? actions : null;
      // A capability change within one origin never silently replaces a
      // pending operation engine with another journal implementation.
      if (mode && (uiKind === null || uiKind === mode)) {
        uiKind = mode; enabledActions = mode;
        callUI ??= (mode === "call" ? createStaffCall : createStaffOperationUI)({ document: doc, window: env, fetchImpl: fetcher, now,
          seatOnly: mode === "seat",
          security: () => ({ active: started && authenticated && !paused && !needsLogin && !logoutPending,
            ready: canBrowse() && enabledActions === mode, version: authVersion, csrf }), refresh,
          authFailure: () => { lockData("認証を確認できません。未確定操作は保持しています。再ログインしてください。", { expired: true }); env.location.replace("/staff/login"); },
          validRow, validMetadata, rowSignature, metadataSignature });
        callUI.update({ metadata: active.metadata, rows: [...active.rows, ...recent.rows] });
        // The same row stays open only while it offers exactly the same buttons.
        if (swipeEntry && executableActions(swipeEntry.row).join() !== swipeEntry.swipeActions.join()) closeRowActions();
        text("staff-access-label", `共有認証・合成${mode.replace(",", "／")}限定`);
        text("staff-list-help", `番号で詳細を表示 · 左スワイプ／「⋯」から${LAB_LABELS[mode]}（合成データ限定）`);
        text("staff-footer", `開発用合成データ · ${LAB_LABELS[mode]}のみ`);
      } else {
        if (enabledActions) closeMenu();
        closeRowActions();
        enabledActions = null;
        callUI?.suspend();
        text("staff-access-label", "共有認証・閲覧のみ");
        text("staff-list-help", "番号で詳細を表示 · 「⋯」で閲覧専用メニュー");
        text("staff-footer", "閲覧専用 · 状態変更・訂正・通知は未接続です。");
      }
      for (const { prefix } of SHEETS) disabled(`${prefix}-tab`, false);
      applyTabs();
      text("updated-at", `${new Date(now()).toLocaleTimeString("ja-JP", { timeZone: "Asia/Tokyo" })} に全件取得 · 5秒ごとに更新`);
      message("");
      return true;
    } catch (error) {
      if (!current()) return false;
      if (error.code === "auth") {
        lockData("認証を確認できません。再ログインしてください。", { expired: true });
        env.location.replace("/staff/login");
      } else {
        clearData(); hidden("staff-view", true);
        if (!authenticated) csrf = "";
        message(error.code === "conflict" ? "取得中に受付情報が変わりました。次の更新で全件を取り直します。"
          : error.code === "incomplete" ? "全件を取得できないため、組数を表示していません。"
            : "最新情報を確認できません。通信とセッションを確認し、再取得してください。");
      }
      return false;
    } finally {
      if (version === refreshVersion) {
        disabled("refresh-button", needsLogin || logoutPending);
        schedulePoll();
      }
    }
  }

  async function openDetail(id) {
    if (!authenticated || paused || logoutPending || !UUID.test(id) || displayedVersion === null) return false;
    closeInteractions(); closeDetail();
    detailReturnTarget = rowNodes.get(`${selectedTab}:${id}`)?.button ?? null;
    const version = detailVersion, authentication = authVersion, listVersion = displayedVersion;
    const current = () => started && !paused && !logoutPending && authenticated && version === detailVersion && authentication === authVersion;
    try {
      const result = await request(`/staff/receptions/${encodeURIComponent(id)}/operation-context`, { purpose: "detail" });
      if (!current()) return false;
      if (!validMetadata(result?.metadata) || !validRow(result.reception) || result.reception.id !== id) throw new ReadError("invalid");
      if (result.metadata.view_version !== listVersion || displayedVersion !== listVersion
          || metadataSignature(result.metadata) !== metadataSignature(displayedMetadata)) throw new ReadError("conflict");
      const row = result.reception, metadata = result.metadata;
      closeInteractions(); // R5: a row opened while details were loading closes when they appear.
      detailTarget = { key: `${selectedTab}:${id}`, signature: rowSignature(row) };
      const fields = element("dl", undefined, "detail-fields");
      const add = (label, value) => fields.append(element("dt", label), element("dd", String(value ?? "—")));
      add("受付番号", numberText(row.display_number)); add("受付日時", timeText(row.received_at));
      add("人数", `大人 ${row.adults}名 · 子供 ${row.children}名`); add("現在の状態", LABELS[row.status]);
      add("案内日時", timeText(row.seated_at)); add("実待ち時間", row.actual_wait_minutes === null ? "—" : `${row.actual_wait_minutes}分`);
      const extra = element("details");
      extra.append(element("summary", "管理用の参照情報"));
      const refs = element("dl", undefined, "detail-fields");
      const ref = (label, value) => refs.append(element("dt", label), element("dd", String(value ?? "—")));
      ref("受付ID", row.id); ref("受付順", row.reception_order); ref("revision", row.revision);
      ref("database_id", metadata.database_id); ref("write_epoch", metadata.write_epoch);
      ref("有効な案内イベントID", row.valid_seating_event?.event_id);
      ref("案内前の状態", LABELS[row.valid_seating_event?.from_status] ?? "—");
      extra.append(refs);
      get("detail-content").replaceChildren(fields, extra);
      text("detail-title", `${numberText(row.display_number)}の詳細`);
      hidden("detail-view", false); get("detail-title")?.focus();
      return true;
    } catch (error) {
      if (!current()) return false;
      closeInteractions(); closeDetail(); // R5: also when the read fails (409, network).
      if (error.code === "auth") {
        lockData("認証を確認できません。再ログインしてください。", { expired: true });
        env.location.replace("/staff/login");
      } else message(error.code === "conflict" ? "受付情報が変わりました。最新の一覧から詳細を選び直してください。" : "詳細を取得できません。再度選択してください。");
      return false;
    }
  }

  async function login(event) {
    event?.preventDefault();
    if (!started || page !== "login" || loginBusy || paused) return false;
    let credential = get("staff-token").value;
    get("staff-token").value = "";
    if (!credential) { message("共有スタッフ認証情報を入力してください。", true); return false; }
    loginBusy = true; disabled("login-button", true); disabled("staff-token", true);
    const version = ++authVersion;
    message("認証を確認しています…", true);
    try {
      const began = now();
      const result = await request("/staff/session", { method: "POST", headers: { "X-Staff-Token": credential } });
      credential = "";
      if (!started || version !== authVersion || paused) return false;
      absoluteDeadline = null; acceptSession(result, began);
      message("ログインしました。受付画面を開きます。", true);
      env.location.replace("/staff/");
      return true;
    } catch (error) {
      if (!started || version !== authVersion || paused) return false;
      csrf = "";
      message(error.code === "rate" ? "試行回数の上限です。1分以上おいて再試行してください。"
        : error.code === "auth" ? "認証できませんでした。認証情報と接続先を確認してください。"
          : "ログイン結果を確認できません。通信を確認して再試行してください。", true);
      return false;
    } finally {
      credential = ""; loginBusy = false;
      if (started && version === authVersion) { disabled("login-button", false); disabled("staff-token", false); }
    }
  }

  async function logout() {
    if (!started || logoutBusy || !authenticated && !logoutPending) return false;
    logoutPending = true; logoutBusy = true;
    logoutCsrf = csrf || logoutCsrf;
    lockData("ログアウトを確認しています…");
    disabled("logout-button", true);
    function confirmed() {
      logoutPending = false; logoutCsrf = ""; needsLogin = true;
      env.clearTimeout(expiryTimer);
      message("ログアウトしました。");
      env.location.replace("/staff/login");
      return true;
    }
    try {
      const result = await request("/staff/session", { method: "DELETE", headers: { "X-CSRF-Token": logoutCsrf } });
      if (!started) return false;
      if (result?.authenticated !== false) throw new ReadError("invalid");
      return confirmed();
    } catch (error) {
      if (!started) return false;
      if (error.code === "auth") {
        try {
          // DELETE 401 may also mean bad CSRF. Confirm with a safe session GET;
          // this check never restores receipt data or starts polling.
          const session = await request("/staff/session");
          if (!started) return false;
          if (validSession(session)) logoutCsrf = session.csrf_token;
        } catch (check) {
          if (!started) return false;
          if (check.status === 401) return confirmed();
        }
      }
      // A lost response does not prove that the server invalidated its session.
      message("ログアウト完了を確認できません。受付情報は非表示です。「ログアウトを再試行」を押してください。");
      text("logout-button", "ログアウトを再試行");
      disabled("logout-button", false);
      return false;
    } finally { logoutBusy = false; }
  }

  async function start() {
    started = true; paused = doc.visibilityState === "hidden";
    clearData(); hidden("staff-view", true);
    if (!secureOrigin()) {
      lockData("スタッフ専用のHTTPS接続で開いてください。", { expired: true });
      disabled("login-button", true); disabled("staff-token", true);
      return false;
    }
    if (paused || logoutPending) return false;
    if (page === "receptions") return refresh();
    const version = ++authVersion;
    try {
      const began = now();
      const result = await request("/staff/session");
      if (!started || version !== authVersion || paused) return false;
      acceptSession(result, began);
      env.location.replace("/staff/");
      return true;
    } catch (error) {
      if (!started || version !== authVersion || paused) return false;
      message(error.code === "auth" ? "共有スタッフ認証情報を入力してください。" : "認証状態を確認できません。接続を確認してください。", true);
      disabled("login-button", false); disabled("staff-token", false);
      return false;
    }
  }

  function pause() {
    paused = true; authVersion += 1; authenticated = false; csrf = "";
    abortReads(); clearData(); hidden("staff-view", true);
    if (get("staff-token")) get("staff-token").value = "";
    message("画面を再表示したときに認証と最新情報を確認します。", page === "login");
  }
  function resume() { if (started && !logoutPending) { paused = false; void start(); } }
  function visibility() { if (doc.visibilityState === "hidden") pause(); else resume(); }
  function submit(event) { void login(event); }
  function refreshClick() { void refresh(); }
  function logoutClick() { void logout(); }
  const tabHandlers = SHEETS.map(sheet => ({ sheet, click: () => { selectTab(sheet.key); } }));
  function tabKey(event) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) || !canBrowse()) return;
    event.preventDefault();
    const index = SHEETS.findIndex(sheet => sheet.key === selectedTab);
    const next = event.key === "Home" ? 0 : event.key === "End" ? SHEETS.length - 1
      : (index + (event.key === "ArrowRight" ? 1 : -1) + SHEETS.length) % SHEETS.length;
    selectTab(SHEETS[next].key, { focus: true });
  }
  function menuCloseClick() { closeMenu({ restoreFocus: true }); }
  function detailCloseClick() { closeDetail({ restoreFocus: true }); }
  function keyDown(event) {
    if (event.key !== "Escape") return;
    if (menuEntry) { event.preventDefault(); closeMenu({ restoreFocus: true }); }
    else if (swipeEntry) { event.preventDefault(); closeRowActions({ restoreFocus: true }); }
    else if (get("detail-view") && !get("detail-view").hidden) { event.preventDefault(); closeDetail({ restoreFocus: true }); }
  }
  function pointerDown(event) {
    // A new press with the same pointerId is an independent tap; expired entries are dropped.
    spentPresses.delete(event.pointerId);
    for (const [id, until] of spentPresses) if (until <= now()) spentPresses.delete(id);
    if (["touch", "pen"].includes(event.pointerType)) {
      pointers.add(event.pointerId);
      if (pointers.size > 1 || event.isPrimary === false) abandonGesture();
    }
    if (menuEntry && !get("row-menu").contains(event.target) && !menuEntry.trigger.contains(event.target)) closeMenu();
    // Touching outside the open row only closes it; its click must not reach what lay underneath.
    // R1: the click of this press waits for its own release, however long it is held.
    if (swipeEntry && !swipeEntry.item.contains(event.target)) {
      closeRowActions(); spendPress(event.pointerId, true);
    }
  }
  function pointerEnd(event) {
    pointers.delete(event.pointerId);
    lastReleased = event.pointerId;
    if (spentPresses.get(event.pointerId) === Infinity) spentPresses.set(event.pointerId, now() + CLICK_SUPPRESS_MS);
    // R7: only the gesture's own pointer can end it here.
    if (gesture?.pointerId === event.pointerId && (event.type === "pointercancel" || !gesture.entry.item.contains(event.target))) {
      spendPress(event.pointerId, false); abandonGesture();
    }
  }
  function suppressClick(event) {
    if (event.detail === 0) return; // keyboard activation is never suppressed
    // A click carries its pointerId where supported; otherwise it follows the last release.
    const id = Number.isInteger(event.pointerId) && event.pointerId >= 0 ? event.pointerId : lastReleased;
    if (now() < (spentPresses.get(id) ?? 0)) {
      event.preventDefault(); event.stopImmediatePropagation();
    }
  }
  // R7: a release lost while the window was inactive must not count as a second finger later.
  function windowBlur() { pointers.clear(); closeInteractions(); }
  function focusIn(event) {
    if (menuEntry && !get("row-menu").contains(event.target) && event.target !== menuEntry.trigger) closeMenu();
    if (swipeEntry && !swipeEntry.item.contains(event.target)) closeRowActions();
  }
  function listScroll() { closeInteractions(); }
  get("login-form")?.addEventListener("submit", submit);
  get("refresh-button")?.addEventListener("click", refreshClick);
  get("logout-button")?.addEventListener("click", logoutClick);
  get("detail-close")?.addEventListener("click", detailCloseClick);
  for (const { sheet, click } of tabHandlers) {
    get(`${sheet.prefix}-tab`)?.addEventListener("click", click);
    get(`${sheet.prefix}-tab`)?.addEventListener("keydown", tabKey);
  }
  get("row-menu-close")?.addEventListener("click", menuCloseClick);
  get("reception-scroll")?.addEventListener("scroll", listScroll, { passive: true });
  doc.addEventListener("keydown", keyDown);
  doc.addEventListener("pointerdown", pointerDown, true);
  doc.addEventListener("pointerup", pointerEnd, true); doc.addEventListener("pointercancel", pointerEnd, true);
  doc.addEventListener("click", suppressClick, true); doc.addEventListener("focusin", focusIn);
  doc.addEventListener("visibilitychange", visibility);
  env.addEventListener("pagehide", pause); env.addEventListener("pageshow", resume);
  env.addEventListener("blur", windowBlur);

  function stop() {
    started = false; authVersion += 1; authenticated = false; csrf = ""; logoutCsrf = "";
    abortReads(); env.clearTimeout(expiryTimer); clearData(); hidden("staff-view", true);
    callUI?.stop();
    get("login-form")?.removeEventListener("submit", submit);
    get("refresh-button")?.removeEventListener("click", refreshClick);
    get("logout-button")?.removeEventListener("click", logoutClick);
    get("detail-close")?.removeEventListener("click", detailCloseClick);
    for (const { sheet, click } of tabHandlers) {
      get(`${sheet.prefix}-tab`)?.removeEventListener("click", click);
      get(`${sheet.prefix}-tab`)?.removeEventListener("keydown", tabKey);
    }
    get("row-menu-close")?.removeEventListener("click", menuCloseClick);
    get("reception-scroll")?.removeEventListener("scroll", listScroll);
    doc.removeEventListener("keydown", keyDown);
    doc.removeEventListener("pointerdown", pointerDown, true);
    doc.removeEventListener("pointerup", pointerEnd, true); doc.removeEventListener("pointercancel", pointerEnd, true);
    doc.removeEventListener("click", suppressClick, true); doc.removeEventListener("focusin", focusIn);
    doc.removeEventListener("visibilitychange", visibility);
    env.removeEventListener("pagehide", pause); env.removeEventListener("pageshow", resume);
    env.removeEventListener("blur", windowBlur);
  }
  return { start, stop, refresh, login, logout, openDetail, closeDetail, selectTab };
}

if (typeof document !== "undefined" && document.body?.dataset.staffPage) {
  const app = createStaffApp({ document });
  void app.start();
}
