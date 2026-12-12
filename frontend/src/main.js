import { ApiError, api, hasSession, isLocalEmulator, signIn, signOut } from "./api.js";

const app = document.querySelector("#app");
const dialog = document.querySelector("#app-dialog");
const toastRegion = document.querySelector("#toast-region");
const config = window.CARE_RELAY_CONFIG;
const demoPassword = "DemoPass123!";
const ROUTE_LOAD_TIMEOUT_MS = 25_000;

const state = {
  unread: 0,
  officerFilter: "all",
  recoveryWatcher: null,
  user: null,
  clock: null,
  cases: [],
  overviewPage: 1,
  intakeQueue: "new",
  recoveryFilter: "decisions",
  overviewFilter: "all",
  overviewSearch: "",
  directory: {},
  workspaceStaff: {},
  menuOpen: false,
  notifications: [],
  policy: null,
  nextCaseCursor: null,
  nextNotificationCursor: null,
  students: {},
  studentDirectoryLoaded: false,
  studentDirectoryLoading: false,
};

let routeRenderVersion = 0;
const directoryInFlight = new Map();
const pendingCreates = new Map();

const demoAccounts = [
  { email: "ada.coordinator@demo.local", label: "Coordinator", name: "Ada Coordinator" },
  { email: "ria.counselling@demo.local", label: "Department officer", name: "Ria Counselling" },
  { email: "sam.counselling@demo.local", label: "Backup officer", name: "Sam Counselling" },
  { email: "lee.academic@demo.local", label: "Department officer", name: "Lee Academic" },
  { email: "aarav.student@demo.local", label: "Student", name: "Aarav Student" },
  { email: "noor.supervisor@demo.local", label: "Supervisor", name: "Noor Supervisor" },
];

const svg = (name, size = 18) => {
  const shapes = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    alert: '<path d="m12 3 9 17H3L12 3Z"/><path d="M12 9v4m0 3h.01"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/>',
    inbox: '<path d="M4 4h16v16H4z"/><path d="M4 13h4l2 3h4l2-3h4"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.8"/><path d="m16 16 5 5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
    back: '<path d="m15 18-6-6 6-6"/><path d="M9 12h11"/>',
    lock: '<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M5.5 9a7 7 0 0 1 12-2L20 12M4 12l2.5 5a7 7 0 0 0 12-2"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
    logout: '<path d="M10 17l5-5-5-5M15 12H3"/><path d="M12 3h7a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-7"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.6a8 8 0 0 1-1.6.9l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.6-.9l-1.7.6-1.4-2.4 1.4-1.1a8 8 0 0 1 0-1.9L6.1 12l1.4-2.4 1.7.6a8 8 0 0 1 1.6-.9l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.6.9l1.7-.6 1.4 2.4-1.4 1.1a8 8 0 0 1-.1 1.9Z"/>',
  };
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[name] || shapes.grid}</svg>`;
};

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function initials(name = "CareRelay") {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() || "").join("");
}

function dateValue(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value === "object" && typeof value._seconds === "number") return new Date(value._seconds * 1000 + Math.floor((value._nanoseconds || 0) / 1e6));
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dateLabel(value, options = { dateStyle: "medium", timeStyle: "short" }) {
  const date = dateValue(value);
  if (!date) return "Not set";
  return new Intl.DateTimeFormat(undefined, options).format(date);
}

function untilLabel(value) {
  const date = dateValue(value);
  const now = dateValue(state.clock) || new Date();
  if (!date) return "No deadline";
  const delta = date.getTime() - now.getTime();
  const hours = Math.floor(Math.abs(delta) / 3600000);
  if (delta < 0 && Math.abs(delta) < 3600000) return "Overdue <1h";
  if (delta >= 0 && delta < 3600000) return "Due soon";
  if (delta < 0) return hours >= 48 ? `${Math.floor(hours / 24)}d overdue` : `${Math.max(1, hours)}h overdue`;
  if (hours < 48) return `Due in ${hours}h`;
  return `Due ${dateLabel(date, { dateStyle: "medium" })}`;
}

function routePath() {
  return (location.hash.replace(/^#\/?/, "") || "home").split("/").filter(Boolean).map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
}

function homeFor(role) {
  if (role === "student") return "support";
  if (role === "officer") return "requests";
  if (role === "supervisor") return "recovery";
  return "overview";
}

function friendlyRole(role) {
  return ({ coordinator: "Welfare coordinator", officer: "Department officer", student: "Student", supervisor: "Supervisor" })[role] || "CareRelay member";
}

function go(path) {
  state.menuOpen = false;
  const next = `#/${path.replace(/^#?\/?/, "")}`;
  if (location.hash === next) void renderRoute();
  else location.hash = next;
}

function showToast(message, isError = false) {
  const toast = document.createElement("div");
  toast.className = `toast${isError ? " error" : ""}`;
  toast.textContent = message;
  toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), isError ? 14000 : 5000);
}

function showLogin(message = "") {
  clearWorkspaceState();
  const error = message ? `<div class="notice notice-error" role="alert">${esc(message)}</div>` : "";
  app.innerHTML = `
    <main class="login-layout" id="main-content">
      <section class="login-hero" aria-label="About CareRelay">
        <div>
          <div class="brand"><span class="brand-symbol" aria-hidden="true">⌁</span>CareRelay</div>
          <p class="eyebrow" style="color:#bad5ca">UNIVERSITY SUPPORT, COORDINATED</p>
          <p class="login-hero-heading">Move the case.<br />Not the student.</p>
          <p class="login-hero-copy">CareRelay connects support teams so students can focus on getting help, while each department knows what it has agreed to do.</p>
        </div>
        <div class="journey" aria-label="Support journey">
          <div class="journey-step"><strong>01 &nbsp;Requested</strong>A need is logged</div>
          <div class="journey-step"><strong>02 &nbsp;Committed</strong>An owner accepts</div>
          <div class="journey-step"><strong>03 &nbsp;Delivered</strong>Support is provided</div>
          <div class="journey-step"><strong>04 &nbsp;Verified</strong>The student confirms</div>
        </div>
      </section>
      <section class="login-side">
        <div class="login-card">
          <p class="eyebrow">WELCOME TO CARERELAY</p>
          <h1>Sign in</h1>
          <p class="login-card-intro">Use your university account. CareRelay opens the right workspace automatically.</p>
          ${error}
          <form id="login-form" data-form="login" novalidate>
            <div class="form-field"><label for="login-email">University email</label><input class="form-control" id="login-email" name="email" type="email" autocomplete="username" required placeholder="name@university.edu" /></div>
            <div class="form-field"><label for="login-password">Password</label><div class="input-with-button"><input class="form-control" id="login-password" name="password" type="password" autocomplete="current-password" required placeholder="Enter your password" /><button class="password-toggle" type="button" data-action="toggle-password" aria-controls="login-password">Show</button></div></div>
            <p class="form-error" id="login-error" aria-live="polite"></p>
            <button class="button button-primary button-block" type="submit">Sign in ${svg("arrow", 16)}</button>
          </form>
          <details class="demo-accounts">
            <summary>Try a synthetic demo account</summary>
            <p class="form-hint">Local prototype accounts only. Password: <span class="mono">${esc(demoPassword)}</span></p>
            <div class="demo-list">${demoAccounts.map((account) => `<div class="demo-account"><div><strong>${esc(account.label)}</strong><div class="demo-email">${esc(account.email)}</div></div><button class="demo-use" type="button" data-action="use-demo" data-email="${esc(account.email)}">Fill sign-in</button></div>`).join("")}</div>
          </details>
        </div>
      </section>
    </main>`;
  document.querySelector("#login-email")?.focus({ preventScroll: true });
}

function clearWorkspaceState() {
  directoryInFlight.clear();
  pendingCreates.clear();
  toastRegion.replaceChildren();
  if (dialog.open) dialog.close();
  Object.assign(state, {
    unread: 0,
    officerFilter: "all",
    recoveryWatcher: null,
    user: null,
    clock: null,
    cases: [],
    overviewPage: 1,
    intakeQueue: "new",
    recoveryFilter: "decisions",
    overviewFilter: "all",
    overviewSearch: "",
    directory: {},
    workspaceStaff: {},
    menuOpen: false,
    notifications: [],
    policy: null,
    nextCaseCursor: null,
    nextNotificationCursor: null,
    students: {},
    studentDirectoryLoaded: false,
    studentDirectoryLoading: false,
  });
}

function navItems(role) {
  if (role === "coordinator") return [
    { path: "overview", label: "Cases", icon: "grid" },
    { path: "intake", label: "Student intake", icon: "inbox" },
    { path: "recovery", label: "Recovery", icon: "alert" },
    { path: "notifications", label: "Notifications", icon: "bell" },
  ];
  if (role === "supervisor") return [
    { path: "overview", label: "Cases", icon: "grid" },
    { path: "recovery", label: "Recovery & review", icon: "alert" },
    { path: "notifications", label: "Notifications", icon: "bell" },
    { path: "settings", label: "Policy & settings", icon: "settings" },
  ];
  if (role === "officer") return [
    { path: "requests", label: "My requests", icon: "inbox" },
    { path: "notifications", label: "Notifications", icon: "bell" },
    { path: "settings", label: "Availability", icon: "settings" },
  ];
  return [
    { path: "support", label: "My support", icon: "grid" },
    { path: "intake", label: "My requests", icon: "inbox" },
    { path: "notifications", label: "Notifications", icon: "bell" },
  ];
}

function focusMain(target = document.querySelector("#main-content")) {
  if (!target) return;
  target.tabIndex = -1;
  target.focus();
}

async function refreshUnread() {
  const user = state.user;
  if (!user || document.hidden) return;
  try {
    const result = await api("/v1/notifications/unread");
    if (state.user !== user) return;
    state.unread = result.count;
    for (const link of document.querySelectorAll('a[href="#/notifications"]')) {
      link.querySelector(".nav-count, .notification-dot")?.remove();
      link.setAttribute("aria-label", result.count ? "Notifications, " + result.count + " unread" : "Notifications");
      if (!result.count) continue;
      const badge = document.createElement("span");
      badge.className = link.classList.contains("nav-link") ? "nav-count" : "notification-dot";
      badge.setAttribute("aria-hidden", "true");
      if (badge.className === "nav-count") badge.textContent = result.count > 9 ? "9+" : result.count;
      link.append(badge);
    }
  } catch { /* Keep the last known count during a temporary connection loss. */ }
}

function recoveryWatcherMessage() {
  if (!state.recoveryWatcher) return "Automatic recovery status unavailable.";
  return state.recoveryWatcher.active ? "Automatic recovery is running." : "Automatic recovery has not checked in recently. Check the local emulator terminal.";
}

async function refreshWorkspaceTime() {
  const version = routeRenderVersion;
  const user = state.user;
  if (!user || !isLocalEmulator() || document.hidden || dialog.open) return;
  const name = currentRouteName();
  if (!["overview", "recovery", "case", "requests", "support"].includes(name)) return;
  if (name === "recovery") {
    void api("/v1/demo/recovery-status").then((status) => {
      if (version !== routeRenderVersion || state.user !== user) return;
      state.recoveryWatcher = status;
      const label = app.querySelector("#recovery-watcher");
      if (label) label.textContent = recoveryWatcherMessage();
    }).catch(() => {});
  }
  try {
    const profile = await api("/v1/me");
    if (version !== routeRenderVersion || state.user !== user || dialog.open) return;
    const before = dateValue(state.clock)?.getTime() || 0;
    const after = dateValue(profile.serverTime)?.getTime() || 0;
    if (Math.abs(after - before) < 60_000) return;
    const active = document.activeElement;
    if (app.contains(active) && active.id !== "main-content") return;
    if (name === "overview" || name === "recovery" || name === "requests" || name === "support") {
      state.clock = profile.serverTime;
      app.innerHTML = ({ overview: coordinatorOverview, recovery: recoveryPage, requests: officerRequests, support: () => renderShell(studentSupport(), "support") })[name]();
      if (active?.id === "main-content") focusMain();
    } else await renderRoute();
  } catch { /* Keep the existing clock and page during a temporary outage. */ }
}

function staffName(id) {
  if (id === state.user?.id) return state.user.displayName;
  return (Object.hasOwn(state.workspaceStaff, id) ? state.workspaceStaff[id] : undefined) || Object.values(state.directory).flat().find((person) => person.id === id)?.displayName || "Assigned staff member";
}

function unreadCount() {
  return state.unread;
}

function renderNav(active) {
  const items = navItems(state.user.role);
  const unread = unreadCount();
  const links = items.map((item) => `<a class="nav-link${active === item.path ? " active" : ""}" href="#/${item.path}" ${active === item.path ? 'aria-current="page"' : ""}><span class="nav-label">${svg(item.icon)}<span>${esc(item.label)}</span></span>${item.path === "notifications" && unread ? `<span class="nav-count" aria-label="${unread} unread">${unread > 9 ? "9+" : unread}</span>` : item.path === "recovery" && state.cases ? `<span class="nav-count">${state.cases.flatMap((row) => row.commitments || []).filter((c) => c.state === "requires_human_decision").length || ""}</span>` : ""}</a>`).join("");
  return `<nav class="nav-list" aria-label="Workspace">${links}</nav>`;
}

function renderShell(content, active = "") {
  const user = state.user;
  const unread = unreadCount();
  const avatar = esc(initials(user.displayName));
  const profile = `<div class="user-chip"><span class="avatar" aria-hidden="true">${avatar}</span><div style="min-width:0"><div class="user-name">${esc(user.displayName)}</div><div class="user-role">${esc(friendlyRole(user.role))}${user.departmentId ? ` · ${esc(user.departmentId)}` : ""}</div></div></div>`;
  const nav = renderNav(active);
  const menu = `<div class="mobile-nav${state.menuOpen ? " open" : ""}" id="mobile-nav">${nav}<button type="button" class="sidebar-link" data-action="sign-out">${svg("logout", 16)} Sign out</button></div>`;
  const student = user.role === "student";
  if (student) {
    const page = ensureMainTarget(content);
    return `<div class="content-column care-workspace student-shell"><header class="topbar"><button class="icon-button mobile-menu" type="button" data-action="toggle-menu" aria-label="Open menu" aria-expanded="${state.menuOpen}">${svg("menu")}</button><a class="mobile-brand" href="#/support"><span class="brand-symbol" aria-hidden="true">⌁</span>CareRelay</a><span class="topbar-spacer"> <a class="button button-small button-secondary student-intake-nav" href="#/intake">My requests</a></span><a class="icon-button" href="#/notifications" aria-label="Notifications">${svg("bell")}${unread ? '<span class="notification-dot" aria-hidden="true"></span>' : ""}</a><button class="button button-small button-secondary" type="button" data-action="sign-out">Sign out</button></header>${menu}${page}</div>`;
  }
  const page = ensureMainTarget(content);
  return `<div class="app-shell care-workspace">
    <aside class="sidebar"><div class="sidebar-top"><a class="brand" href="#/${homeFor(user.role)}"><span class="brand-symbol" aria-hidden="true">⌁</span>CareRelay</a><div class="nav-group-label">Workspace</div>${nav}</div><div class="sidebar-footer">${profile}<div class="sidebar-foot-actions"><span class="user-role">${isLocalEmulator() ? "Local demo" : "Secure workspace"}</span><button class="sidebar-link" type="button" data-action="sign-out">${svg("logout", 15)} Sign out</button></div></div></aside>
    <div class="content-column"><header class="topbar"><button class="icon-button mobile-menu" type="button" data-action="toggle-menu" aria-label="Open menu" aria-expanded="${state.menuOpen}">${svg("menu")}</button><a class="mobile-brand" href="#/${homeFor(user.role)}"><span class="brand-symbol" aria-hidden="true">⌁</span>CareRelay</a><span class="topbar-spacer"></span><span class="topbar-note">${isLocalEmulator() ? "Local demo" : "Secure workspace"}</span><a class="icon-button" href="#/notifications" aria-label="Notifications">${svg("bell")}${unread ? `<span class="notification-dot" aria-hidden="true"></span>` : ""}</a></header>${menu}${page}</div>
  </div>`;
}

function ensureMainTarget(content) {
  if (/<main\b[^>]*\bid=["']main-content["']/.test(content)) return content;
  return content.replace(/<main\b/, '<main id="main-content"');
}

function detailHeader(title, subtitle, actions, eyebrow) {
  return pageHeader(title, subtitle, actions, eyebrow).replace("<h1>", "<h2>").replace("</h1>", "</h2>");
}

function pageHeader(title, subtitle = "", actions = "", eyebrow = "") {
  return `<header class="page-header"><div>${eyebrow ? `<p class="eyebrow">${esc(eyebrow)}</p>` : ""}<h1>${esc(title)}</h1>${subtitle ? `<p class="page-subtitle">${esc(subtitle)}</p>` : ""}</div>${actions ? `<div class="page-actions">${actions}</div>` : ""}</header>`;
}

function statusInfo(stateName, caseStatus = false) {
  const source = caseStatus ? ({ open: "Open", awaiting_verification: "Awaiting confirmation", closed: "Verified and closed", closed_unconfirmed: "Closed · unconfirmed" })[stateName] : ({
    pending_response: "Awaiting response",
    accepted: "Committed",
    negotiating: "Date change proposed",
    rejected: "Declined · needs follow-up",
    delivered: "Delivered",
    awaiting_verification: "Delivered · waiting for student confirmation",
    verified: "Verified",
    partial: "Partly received · follow-up needed",
    reopened: "Follow-up in progress",
    closed_unconfirmed: "Closed · no confirmation received",
    requires_human_decision: "Supervisor review needed",
  })[stateName];
  const tone = stateName === "verified" || stateName === "closed" ? "green"
    : ["accepted", "reopened", "open"].includes(stateName) ? "pine"
      : ["pending_response", "delivered", "awaiting_verification", "partial", "closed_unconfirmed"].includes(stateName) ? "amber"
        : stateName === "rejected" ? "red"
          : ["negotiating", "requires_human_decision"].includes(stateName) ? "indigo" : "muted";
  return { label: stateName === "awaiting_verification" && !caseStatus && state.user?.role === "student" ? "Delivered · please confirm" : source || "In progress", tone };
}

function statusHtml(stateName, caseStatus = false, badge = false) {
  const status = statusInfo(stateName, caseStatus);
  return badge
    ? `<span class="status-badge status-${status.tone}"><span class="status-icon"></span>${esc(status.label)}</span>`
    : `<span class="status status-${status.tone}"><span class="status-icon"></span>${esc(status.label)}</span>`;
}

function milestoneIndex(commitment) {
  if (commitment.state === "verified") return 3;
  if (commitment.state === "closed_unconfirmed") return 2;
  if (["delivered", "awaiting_verification", "partial"].includes(commitment.state)) return 2;
  if (commitment.state === "accepted") return 1;
  if (commitment.state === "requires_human_decision") return 0;
  return 0;
}

function milestoneHtml(commitment, compact = false) {
  const labels = ["Requested", "Committed", "Delivered", "Verified"];
  const current = milestoneIndex(commitment);
  const warning = ["awaiting_verification", "delivered", "partial", "closed_unconfirmed"].includes(commitment.state) ? 2
    : ["rejected", "requires_human_decision"].includes(commitment.state) ? 0 : -1;
  return `<div class="milestone-row" aria-label="Support progress">${labels.map((label, index) => {
    const cls = index < current || commitment.state === "verified" && index === 3 ? "done" : index === warning ? "current" : "";
    const visible = compact ? "" : esc(label);
    return `${index ? `<span class="milestone-connector${index <= current ? " done" : ""}"></span>` : ""}<span class="milestone ${cls}">${visible}</span>`;
  }).join("")}</div>`;
}

function stepperHtml(commitment) {
  const labels = ["Requested", "Committed", "Delivered", "Verified"];
  const current = milestoneIndex(commitment);
  const warning = ["awaiting_verification", "delivered", "partial", "closed_unconfirmed"].includes(commitment.state) ? 2
    : ["rejected", "requires_human_decision"].includes(commitment.state) ? 0 : -1;
  return `<div class="stepper" aria-label="${esc(labels[current])} stage${commitment.state === "closed_unconfirmed" ? ", closed without confirmation" : ""}">${labels.map((label, index) => `${index ? `<span class="step-line${index <= current ? " done" : ""}"></span>` : ""}<span class="step-node ${index < current || (commitment.state === "verified" && index === 3) ? "done" : index === warning ? "danger" : index === current ? "current" : ""}"><span class="step-dot"></span><span>${esc(label)}</span></span>`).join("")}</div>`;
}

function deadlineFor(commitment) {
  if (commitment.state === "negotiating") return commitment.negotiationReviewDueAt || commitment.responseDueAt;
  if (["pending_response", "reopened"].includes(commitment.state)) return commitment.responseDueAt;
  if (["accepted", "rejected"].includes(commitment.state)) return commitment.deliveryDueAt;
  if (commitment.state === "awaiting_verification") return commitment.verificationDueAt;
  return null;
}

function isOverdue(commitment) {
  const value = dateValue(deadlineFor(commitment));
  const now = dateValue(state.clock);
  return value && now && value <= now && !["verified", "closed_unconfirmed", "requires_human_decision"].includes(commitment.state);
}

function compareCommitments(a, b) {
  const rank = (item) => item.state === "requires_human_decision" ? 0 : needsAttention(item) ? 1 : deadlineFor(item) ? 2 : 3;
  return rank(a) - rank(b) || (dateValue(deadlineFor(a))?.getTime() ?? Infinity) - (dateValue(deadlineFor(b))?.getTime() ?? Infinity) || 0;
}

function needsAttention(commitment) {
  return ["rejected", "partial", "requires_human_decision"].includes(commitment.state) || isOverdue(commitment);
}

function safeMessage(error) {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : "Something went wrong. Please try again.";
}

async function mapLimit(values, limit, mapper) {
  const output = new Array(values.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (index < values.length) {
      const current = index++;
      output[current] = await mapper(values[current], current);
    }
  });
  await Promise.all(workers);
  return output;
}

async function casePage(cursor) {
  const query = new URLSearchParams({ limit: "20", ...(cursor ? { cursor } : {}) });
  const page = await api("/v1/cases?" + query);
  const summaries = page.items || [];
  const officer = page.kind === "assigned_commitments";
  const ids = [...new Set(summaries.map((item) => officer ? item.caseId : item.id))];
  const details = await mapLimit(ids, 6, async (id) => {
    try { return [id, await api("/v1/cases/" + encodeURIComponent(id))]; }
    catch (error) { if (error.status === 401) throw error; return [id, null]; }
  });
  const byId = Object.fromEntries(details);
  const cases = summaries.flatMap((summary) => {
    const detail = byId[officer ? summary.caseId : summary.id];
    if (!detail) return [];
    if (!officer) return [{ ...detail, summary }];
    const commitment = detail.commitments.find((item) => item.id === summary.commitmentId);
    return commitment ? [{ case: detail.case, commitments: [commitment] }] : [];
  });
  return { cases, missing: summaries.length - cases.length, cursor: page.nextCursor || null };
}

async function loadCases(targetId) {
  const version = routeRenderVersion;
  const first = await casePage();
  const containsTarget = () => first.cases.some(({ commitments }) => commitments.some(({ id }) => id === targetId));
  while (targetId && first.cursor && !containsTarget()) {
    if (version !== routeRenderVersion) return;
    const next = await casePage(first.cursor);
    first.cases.push(...next.cases);
    first.missing += next.missing;
    first.cursor = next.cursor;
  }
  if (version !== routeRenderVersion) return;
  state.cases = first.cases;
  state.missingCases = first.missing;
  state.nextCaseCursor = first.cursor;
}

function casePageFooter() {
  return (state.missingCases ? `<p class="notice notice-error" role="status">Some records could not load. <button class="button button-small" data-action="retry-route" data-route="${esc(location.hash)}">Retry view</button></p>` : "") +
    (state.nextCaseCursor ? `<div class="form-actions"><span class="muted">Showing ${state.cases.length} loaded records</span><button class="button button-secondary" data-action="load-more">Load more</button></div>` : "");
}
async function directory(role, departmentId) {
  const key = `${role}:${departmentId || "all"}`;
  if (role === "student" && state.directory[key]) return state.directory[key];
  const requestedBy = state.user?.id;
  const requestKey = `${requestedBy || "anonymous"}:${key}`;
  if (directoryInFlight.has(requestKey)) return directoryInFlight.get(requestKey);
  const query = new URLSearchParams({ role, limit: "50" });
  if (departmentId) query.set("departmentId", departmentId);
  const request = (async () => {
    try {
      const items = [];
      do {
        const result = await api("/v1/directory?" + query);
        items.push(...(result.items || []));
        if (!result.nextCursor) break;
        query.set("cursor", result.nextCursor);
      } while (state.user?.id === requestedBy);
      if (state.user?.id !== requestedBy) throw new ApiError("Your account changed while loading the directory. Please try again.", 401, "unauthenticated");
      state.directory[key] = items;
      if (role === "student") {
        state.students = Object.fromEntries(state.directory[key].map((person) => [person.id, person.displayName]));
        state.studentDirectoryLoaded = true;
      }
      return state.directory[key];
    } finally {
      directoryInFlight.delete(requestKey);
    }
  })();
  directoryInFlight.set(requestKey, request);
  return request;
}

function hydrateStudentNamesInBackground(renderVersion, routeHash) {
  if (!state.user || !["coordinator", "supervisor"].includes(state.user.role) || state.studentDirectoryLoaded || state.studentDirectoryLoading) return;
  const userId = state.user.id;
  state.studentDirectoryLoading = true;
  void Promise.allSettled([directory("student"), directory("officer"), directory("coordinator")]).then(() => {
    // Student names are a convenience. Keep the already loaded case workspace usable.
  }).finally(() => {
    if (state.user?.id !== userId) return;
    state.studentDirectoryLoaded = true;
    state.studentDirectoryLoading = false;
    if (renderVersion !== routeRenderVersion || routeHash !== location.hash) return;
    const active = document.activeElement;
    if (dialog.open || (app.contains(active) && active.id !== "main-content")) return;
    if (currentRouteName() === "overview") app.innerHTML = coordinatorOverview();
    else if (currentRouteName() === "recovery") app.innerHTML = recoveryPage();
    if (active?.id === "main-content") focusMain();
  });
}

function caseTitle(caseRow) {
  const data = caseRow.case || {};
  const student = data.studentName || state.students?.[data.studentId] || (data.studentId ? `Student ${data.studentId.slice(-5)}` : "Your support");
  return { student, title: data.title || "Support request", id: data.id || caseRow.summary?.id || data.caseId };
}

function allCommitments() {
  return state.cases.flatMap((row) => (row.commitments || []).map((commitment) => ({ row, commitment, ...caseTitle(row) })));
}

function listLoading(title = "Loading your workspace") {
  return `<main class="content" id="main-content" aria-busy="true"><div class="loading-state"><div class="skeleton skeleton-line" aria-hidden="true"></div><div class="skeleton skeleton-line" style="width:30%" aria-hidden="true"></div><div class="metric-grid" aria-hidden="true"><div class="skeleton skeleton-card"></div><div class="skeleton skeleton-card"></div><div class="skeleton skeleton-card"></div><div class="skeleton skeleton-card"></div></div><div class="skeleton skeleton-card" aria-hidden="true"></div><p class="loading-copy" role="status">${esc(title)}…</p></div></main>`;
}

function pageError(title, error, route) {
  return `<main class="content" id="main-content">${pageHeader(title, "We could not load this view.")}<div class="notice notice-error" role="alert">${esc(safeMessage(error))}</div><div class="form-actions"><button class="button button-secondary" type="button" data-action="retry-route" data-route="${esc(route)}">Try again</button></div></main>`;
}

function caseLink(id, label = "Open case", cls = "button button-small button-secondary") {
  return `<a class="${cls}" href="#/case/${encodeURIComponent(id)}">${esc(label)}</a>`;
}

function coordinatorOverview() {
  const entries = allCommitments().sort((a, b) => compareCommitments(a.commitment, b.commitment));
  const attention = entries.filter(({ commitment }) => needsAttention(commitment));
  const caseCount = (items) => new Set(items.map(({ row }) => row.case.id)).size;
  const awaiting = entries.filter(({ commitment }) => commitment.state === "awaiting_verification");
  const activeCases = state.cases.filter(({ case: c }) => !["closed", "closed_unconfirmed"].includes(c.status));
  const deadlines = entries.filter(({ commitment }) => {
    const date = dateValue(deadlineFor(commitment));
    const now = dateValue(state.clock) || new Date();
    return date && date >= now && date.getTime() - now.getTime() < 48 * 3600000;
  });
  const mainAttention = attention[0];
  const attentionCard = mainAttention ? `<section class="spotlight"><div class="spotlight-main"><span class="avatar avatar-small" aria-hidden="true">${esc(initials(mainAttention.student))}</span><div class="spotlight-copy"><div class="status status-indigo"><span class="spotlight-dot"></span>Priority follow-up</div><div class="spotlight-title">${esc(mainAttention.student)} · ${esc(mainAttention.commitment.studentLabel || mainAttention.title)}</div><div class="spotlight-detail">${esc(statusInfo(mainAttention.commitment.state).label)} · Owner remains ${esc(mainAttention.commitment.currentOwnerId === state.user.id ? "with you" : "with " + staffName(mainAttention.commitment.currentOwnerId))}</div></div></div>${caseLink(mainAttention.row.case.id, "Review case", "button button-primary")}</section>` : "";
  const stats = `<div class="metric-grid"><button class="card metric-card metric-alert metric-link" type="button" data-filter="attention"><span class="metric-label">Needs attention</span><span class="metric-value">${caseCount(attention)}</span><span class="metric-underline"></span></button><button class="card metric-card metric-link" type="button" data-filter="active"><span class="metric-label">Active cases</span><span class="metric-value">${activeCases.length}</span><span class="metric-underline"></span></button><button class="card metric-card metric-link" type="button" data-filter="deadlines"><span class="metric-label">Upcoming deadlines</span><span class="metric-value">${caseCount(deadlines)}</span><span class="metric-underline"></span></button><button class="card metric-card metric-warning metric-link" type="button" data-filter="awaiting"><span class="metric-label">Awaiting confirmation</span><span class="metric-value">${caseCount(awaiting)}</span><span class="metric-underline"></span></button></div>`;
  const filter = state.overviewFilter;
  const query = state.overviewSearch.trim().toLowerCase();
  const rows = state.cases.filter((row) => {
    const title = caseTitle(row);
    const matchesSearch = !query || `${title.student} ${title.title} ${title.id}`.toLowerCase().includes(query);
    if (!matchesSearch) return false;
    if (filter === "attention") return row.commitments.some(needsAttention);
    if (filter === "awaiting") return row.commitments.some((commitment) => commitment.state === "awaiting_verification");
    if (filter === "active") return !["closed", "closed_unconfirmed"].includes(row.case.status);
    if (filter === "deadlines") return row.commitments.some((commitment) => {
      const date = dateValue(deadlineFor(commitment)); const now = dateValue(state.clock) || new Date();
      return date && date >= now && date.getTime() - now.getTime() < 48 * 3600000;
    });
    return true;
  });
  const leadFor = (row) => [...row.commitments].sort(compareCommitments)[0];
  rows.sort((a, b) => compareCommitments(leadFor(a) || {}, leadFor(b) || {}));
  const tableRows = rows.slice(0, 20 * state.overviewPage).map((row) => {
    const meta = caseTitle(row);
    const matches = { attention: needsAttention, awaiting: (c) => c.state === "awaiting_verification", deadlines: (c) => { const due = dateValue(deadlineFor(c)); const now = dateValue(state.clock) || new Date(); return due && due >= now && due.getTime() - now.getTime() < 48 * 3600000; } };
    const lead = matches[filter] ? [...row.commitments].sort(compareCommitments).find(matches[filter]) || leadFor(row) : leadFor(row);
    const next = lead ? commitmentNextAction(lead) : "Read case details";
    const closed = ["closed", "closed_unconfirmed"].includes(row.case.status);
    const due = lead ? deadlineFor(lead) : null;
    const owner = lead?.currentOwnerId ? staffName(lead.currentOwnerId) : "Named coordinator";
    const nextActor = lead ? commitmentActionOwner(lead, row.case.coordinatorId) : "";
    return `<tr><td data-label="Case"><a class="ledger-title" href="#/case/${encodeURIComponent(row.case.id)}">${esc(meta.title)}</a><span class="table-secondary">${esc(meta.student)}</span><span class="table-secondary mono">${esc(meta.id)}</span></td><td data-label="Next step"><strong>${esc(next)}</strong>${nextActor ? `<span class="table-secondary">Next action by: ${esc(nextActor)}</span>` : ""}${lead?.studentLabel ? `<span class="table-secondary">${esc(lead.studentLabel)}</span>` : ""}</td><td data-label="Current owner">${esc(owner)}</td><td data-label="Due"><span>${due ? esc(untilLabel(due)) : "—"}</span>${due ? `<span class="table-secondary">${esc(dateLabel(due))}</span>` : ""}</td><td class="table-actions">${closed ? statusHtml(row.case.status, true) : caseLink(row.case.id, lead && needsAttention(lead) ? "Review case" : "Open case")}</td></tr>`;
  }).join("");
  const filterLabel = ({ all: "All cases", attention: "Needs attention", awaiting: "Awaiting confirmation", active: "Active cases", deadlines: "Upcoming deadlines" })[filter] || "All cases";
  const filterOptions = ["all", "active", "attention", "awaiting", "deadlines"];
  const table = `<section class="card table-card"><div class="table-toolbar"><div class="segmented" role="group" aria-label="Filter cases">${filterOptions.map((item) => `<button type="button" class="segment${filter === item ? " active" : ""}" data-filter="${item}" aria-pressed="${filter === item}">${({ all: "All cases", active: "Active", attention: "Needs attention", awaiting: "Awaiting confirmation", deadlines: "Upcoming" })[item]}</button>`).join("")}</div><label class="search-wrap">${svg("search", 16)}<span class="sr-only">Search cases</span><input type="search" value="${esc(state.overviewSearch)}" data-search="cases" placeholder="Search case title, student or ID" /></label><span class="sr-only" aria-live="polite">${rows.length} ${filterLabel.toLowerCase()} found</span></div><div class="data-table-wrap"><table class="data-table"><thead><tr><th>Case</th><th>Next step</th><th>Current owner</th><th>Due</th><th class="table-actions">Action</th></tr></thead><tbody>${tableRows || `<tr><td colspan="5"><div class="empty-state"><div class="empty-icon">${svg("check")}</div><h3>${state.cases.length ? "No matching cases" : "No cases yet"}</h3><p>${state.cases.length ? "Try another search or choose a different filter." : "Create a case to coordinate support between the student and departments."}</p>${!state.cases.length && state.user.role === "coordinator" ? `<button class="button button-primary" type="button" data-action="new-case">${svg("plus", 16)} Create a case</button>` : ""}</div></td></tr>`}</tbody></table></div><div class="form-actions overview-pagination">${rows.length > 20 * state.overviewPage ? `<button class="button button-secondary" data-action="show-more-overview">Show more results</button>` : ""}</div></section>`;
  const actions = state.user.role === "coordinator" ? `<button class="button button-primary" type="button" data-action="new-case">${svg("plus", 17)} New case</button>` : "";
  return renderShell(`<main class="content">${pageHeader("Cases overview", "Each total counts cases. Open a case to see all its commitments.", actions, "Coordinator workspace · active cases")}${attentionCard}${stats}${table}</main>`, "overview");
}

function studentSupport() {
  const cases = state.cases;
  const commitments = cases.flatMap((row) => row.commitments.map((commitment) => ({ row, commitment })));
  const awaiting = commitments.filter(({ commitment }) => commitment.state === "awaiting_verification").sort((a,b) => compareCommitments(a.commitment,b.commitment));
  const next = awaiting[0]?.commitment;
  const help = `<a class="text-link urgent-link" href="${urgentHelpHref()}">Urgent help</a>`;
  const entry = next ? "" : '<button class="button button-primary" data-action="new-intake">Request support</button>';
  const nextStep = next ? `<section class="student-next" aria-labelledby="student-next-title"><p class="eyebrow">Needs your attention</p><h2 id="student-next-title">${esc(next.studentLabel || "Support arrangement")}</h2><p>Support was marked delivered. Tell us whether you received it.${next.nextUpdateAt ? " Please respond by " + esc(dateLabel(next.nextUpdateAt)) + "." : ""}</p><button class="button button-primary" data-action="review-delivered" data-id="${esc(next.id)}">Review delivered support</button>${awaiting.length > 1 ? `<span class="small muted"> ${awaiting.length} arrangements need your confirmation</span>` : ""}</section>` : "";
  const cards = commitments.map(({ row, commitment }) => `<article class="support-card" id="support-${esc(commitment.id)}" tabindex="-1"><div class="card-title-row"><h2 class="commitment-heading">${esc(commitment.studentLabel || "Support request")}</h2>${statusHtml(commitment.state, false, true)}</div><p class="muted small">${esc(statusInfo(commitment.state).label)}${commitment.state === "awaiting_verification" ? " — please let us know whether this helped." : ""}</p>${row.case.coordinatorName ? `<p class="small">Your coordinator: ${esc(row.case.coordinatorName)}</p>` : ""}${commitment.nextUpdateAt ? `<p class="small">${commitment.state === "awaiting_verification" ? "Please respond by" : dateValue(commitment.nextUpdateAt) < dateValue(state.clock) ? "An update was expected by" : "Next expected update"}: ${esc(dateLabel(commitment.nextUpdateAt))}</p>` : ""}${commitment.state === "partial" ? '<p>Your coordinator has been notified and will review what support you still need.</p>' : ""}${milestoneHtml(commitment)}<p><button class="button button-secondary button-small" data-action="contact-coordinator" data-case-id="${esc(row.case.id)}">Contact your coordinator</button></p>${commitment.state === "awaiting_verification" ? `<div class="divider"></div><p><strong>Did you receive this support?</strong></p><p class="muted small">Your answer helps your coordinator understand what still needs attention.</p><div class="request-detail-actions"><button class="button button-primary" data-action="verify" data-id="${esc(commitment.id)}" data-outcome="verified">${svg("check", 16)} Received</button><button class="button button-secondary" data-action="verify" data-id="${esc(commitment.id)}" data-outcome="partial">Partly received</button><button class="button button-danger" data-action="verify" data-id="${esc(commitment.id)}" data-outcome="partial" data-help="true">Still need help</button></div>` : ""}</article>`).join("");
  return `<main class="student-page" id="main-content">${pageHeader(`Hello, ${state.user.displayName.split(" ")[0]}`, "Manage your support and private requests.", entry + '<a class="button button-secondary" href="#/intake">Track requests</a>' + help)}
    ${nextStep}
    <section class="support-list" aria-label="Your support arrangements"><h2>Your support arrangements</h2>${cards || '<div class="empty-state"><h3>No arrangements yet</h3><p>Use Request support to contact a coordinator, or Track requests to check a submission.</p></div>'}</section>${casePageFooter()}
    ${next ? '<p class="form-actions"><button class="button button-secondary" data-action="new-intake">Request support for a new concern</button></p>' : ""}
  </main>`;
}

function overviewRoute() {
  return state.user.role === "student" ? studentSupport() : coordinatorOverview();
}

function officerRequests() {
  const entries = allCommitments().sort((a, b) => compareCommitments(a.commitment, b.commitment));
  const filter = state.officerFilter;
  const visible = entries.filter(({ commitment: c }) => filter === "all" || (filter === "reply" && ["pending_response", "reopened"].includes(c.state) && c.proposedOwnerId === state.user.id) || (filter === "accepted" && c.state === "accepted") || (filter === "completed" && ["awaiting_verification", "verified", "closed_unconfirmed"].includes(c.state)));
  const selectedId = routePath()[1];
  const selected = selectedId ? visible.find(({ commitment }) => commitment.id === selectedId) : visible[0];
  const pending = entries.filter(({ commitment }) => ["pending_response", "negotiating", "reopened"].includes(commitment.state)).length;
  const accepted = entries.filter(({ commitment }) => ["accepted"].includes(commitment.state)).length;
  const delivered = entries.filter(({ commitment }) => ["delivered", "awaiting_verification", "verified"].includes(commitment.state)).length;
  const requestItems = visible.map(({ row, commitment, title }) => `<button class="request-item${selected?.commitment.id === commitment.id ? " selected" : ""}" type="button" data-action="select-request" data-id="${esc(commitment.id)}"><span class="table-primary">${esc(title)}</span><span class="table-secondary">${esc(commitment.studentLabel || "Support request")} · ${esc(untilLabel(deadlineFor(commitment)))}</span><div style="margin-top:7px">${statusHtml(commitment.state)}</div></button>`).join("");
  let detail = `<div class="card request-detail"><div class="empty-state"><div class="empty-icon">${svg("inbox")}</div><h3>${selectedId ? "This request is no longer available" : "Select a request"}</h3><p>${selectedId ? "It may have been reassigned or you may no longer have access." : "Choose one of your assigned requests to view its details and next action."}</p></div></div>`;
  if (selected) {
    const { row, commitment, title } = selected;
    const isProposed = commitment.proposedOwnerId === state.user.id;
    const isCurrent = commitment.currentOwnerId === state.user.id;
    let actions = "";
    if (isProposed && ["pending_response", "reopened"].includes(commitment.state)) actions = `<button class="button button-primary" data-action="accept" data-id="${esc(commitment.id)}">${svg("check", 16)} Accept request</button><button class="button button-secondary" data-action="open-reject" data-id="${esc(commitment.id)}">Decline with reason</button><button class="button button-secondary" data-action="open-negotiate" data-id="${esc(commitment.id)}">Propose a change</button>`;
    else if (isCurrent && commitment.state === "accepted") actions = `<button class="button button-primary" data-action="open-deliver" data-id="${esc(commitment.id)}">Record delivery</button>`;
    else if (commitment.state === "negotiating") actions = `<div class="notice"><strong>Change requested</strong><div class="small">${esc(commitment.negotiationNote || "Your proposed change is with the coordinator for review.")}</div></div>`;
    else if (["awaiting_verification", "delivered"].includes(commitment.state)) actions = `<div class="notice notice-success">Delivery recorded. The student’s confirmation is now pending.</div>`;
    else if (commitment.state === "requires_human_decision") actions = `<div class="notice notice-error">This request has reached the recovery review stage. A supervisor must record the next decision.</div>`;
    detail = `<article class="card request-detail"><div class="status status-indigo"><span class="status-icon"></span>${isProposed && isCurrent ? "Request assigned to you" : isProposed ? (commitment.handover ? "Backup handover request" : "Request for your department") : "Your active commitment"}</div><h2 style="margin-top:8px">${esc(commitment.studentLabel || "Support request")}</h2><p class="muted">Case <span class="mono">${esc(row.case.id)}</span> · ${esc(title)}${state.user.departmentId ? ` · ${esc(state.user.departmentId)}` : ""}</p><div class="divider"></div><div class="detail-tile"><div class="detail-label">Support instructions</div><div class="detail-value">${esc(commitment.supportInstructions || "No additional instructions were provided.")}</div></div><div class="two-column" style="margin-top:12px"><div class="detail-tile"><div class="detail-label">Respond by</div><div class="detail-value">${esc(dateLabel(commitment.responseDueAt))}</div></div><div class="detail-tile"><div class="detail-label">Deliver by</div><div class="detail-value">${esc(dateLabel(commitment.deliveryDueAt))}</div></div></div><p style="margin:14px 0 0">${statusHtml(commitment.state)}</p>${milestoneHtml(commitment)}${commitment.negotiationDecision ? `<p class="notice">Proposal ${esc(commitment.negotiationDecision === "approve" ? "approved" : "declined")}: ${esc(commitment.negotiationDecisionNote)}</p>` : ""}<div class="request-detail-actions">${actions}</div><p class="muted small" style="margin:15px 0 0">The current owner remains responsible until the invited officer accepts.</p></article>`;
  }
  return renderShell(`<main class="content">${pageHeader("My requests", "Department tasks assigned to you. Only the details needed for your work are shown.", "", "Department workspace")}

    <div class="notice" style="margin-bottom:14px">${svg("lock", 15)} &nbsp;You can see work assigned or offered to you. Private case notes are visible only to authorized coordinators and supervisors.</div>
    <div class="segmented" role="group" aria-label="Filter requests">${Object.entries({ all: "All", reply: "Needs reply", accepted: "Accepted", completed: "Completed" }).map(([key,label]) => `<button class="segment${filter === key ? " active" : ""}" aria-pressed="${filter === key}" data-action="filter-requests" data-filter-value="${key}">${label} <span class="small" aria-hidden="true">${({ all: entries.length, reply: pending, accepted, completed: delivered })[key]}</span><span class="sr-only"> (${({ all: entries.length, reply: pending, accepted, completed: delivered })[key]})</span></button>`).join("")}</div><section class="requests-layout"><div class="request-list">${requestItems || `<div class="empty-state"><div class="empty-icon">${svg("check")}</div><h3>${entries.length ? "No matching requests" : "No requests assigned"}</h3><p>${entries.length ? "Choose another filter or load more requests." : "New requests from coordinators will appear here."}</p></div>`}</div>${detail}</section>${casePageFooter()}
  </main>`, "requests");
}

function commitmentActionOwner(commitment, coordinatorId) {
  if (["pending_response", "reopened"].includes(commitment.state)) return staffName(commitment.proposedOwnerId);
  if (commitment.state === "accepted") return staffName(commitment.currentOwnerId);
  if (commitment.state === "awaiting_verification") return "Student";
  if (commitment.state === "requires_human_decision") return "Supervisor";
  if (["negotiating", "partial"].includes(commitment.state)) return staffName(coordinatorId);
  if (commitment.state === "rejected") return "Recovery or coordinator";
  return "";
}

function commitmentNextAction(commitment) {
  return ({ pending_response: "Invited officer to respond", negotiating: "Coordinator to review the proposal", rejected: "Review recovery options", accepted: "Current owner to deliver support", awaiting_verification: "Student to confirm receipt", partial: commitment.studentResponse === "not_received" ? "Coordinator to follow up. Student still needs this support." : "Coordinator to follow up on partial support", reopened: "Invited officer to respond to the reopened request", requires_human_decision: "Supervisor to review", verified: "Support confirmed", closed_unconfirmed: "Closed without student confirmation" })[commitment.state] || "Review this commitment";
}

function coordinatorCommitmentCard(row, commitment) {
  const attention = needsAttention(commitment);
  const mayAct = state.user.role === "coordinator" && row.case.coordinatorId === state.user.id;
  const canApprove = mayAct && commitment.state === "negotiating";
  const canReopen = mayAct && ["partial", "verified", "closed_unconfirmed"].includes(commitment.state);
  const canClose = mayAct && commitment.state === "awaiting_verification" && dateValue(commitment.verificationDueAt) && dateValue(commitment.verificationDueAt) <= dateValue(state.clock);
  const deadline = deadlineFor(commitment);
  return `<article id="commitment-${esc(commitment.id)}" tabindex="-1" class="commitment-card${attention ? " needs-attention" : ""}"><div class="card-title-row"><h2 class="commitment-heading">${esc(commitment.studentLabel || "Support request")}</h2>${statusHtml(commitment.state, false, true)}</div><div class="commitment-meta"><span>Department: ${esc(commitment.targetDepartmentId)}</span><span>Current owner: ${esc(staffName(commitment.currentOwnerId))}</span><span>Proposed owner: ${esc(staffName(commitment.proposedOwnerId))}</span>${deadline ? `<span>Next deadline: ${esc(dateLabel(deadline))}</span>` : ""}</div><p class="small"><strong>Next:</strong> ${esc(commitmentNextAction(commitment))}</p>${milestoneHtml(commitment)}<div class="private-note"><div class="private-note-label">${svg("lock", 13)} &nbsp;Department instructions</div><div class="small">${esc(commitment.supportInstructions || "No additional instructions.")}</div></div>${commitment.rejectionReason ? `<div class="notice notice-error" style="margin-top:11px"><strong>Declined with reason:</strong> ${esc(commitment.rejectionReason)}</div>` : ""}${commitment.negotiationNote ? `<div class="notice" style="margin-top:11px"><strong>Proposed change:</strong> ${esc(commitment.negotiationNote)}${commitment.proposedResponseDueAt ? `<div class="small">Requested response date: ${esc(dateLabel(commitment.proposedResponseDueAt))}</div>` : ""}</div>` : ""}${commitment.proposedDeliveryDueAt && commitment.state === "negotiating" ? `<p class="small">Proposed delivery: ${esc(dateLabel(commitment.proposedDeliveryDueAt))}</p>` : ""}${commitment.deliveryProof ? `<div class="detail-tile"><strong>Delivery record</strong><div>${esc(commitment.deliveryProof)}</div></div>` : ""}${mayAct ? `<button class="button button-secondary button-small" data-action="edit-label" data-id="${esc(commitment.id)}" data-label="${esc(commitment.studentLabel)}">Edit student-facing label</button>` : ""}${canApprove ? `<div class="request-detail-actions"><button class="button button-primary button-small" data-action="negotiation-decision" data-id="${esc(commitment.id)}" data-decision="approve">Approve dates</button><button class="button button-secondary button-small" data-action="negotiation-decision" data-id="${esc(commitment.id)}" data-decision="reject">Decline proposal</button></div>` : ""}${canReopen ? `<div class="request-detail-actions"><button class="button button-secondary button-small" data-action="open-reopen" data-id="${esc(commitment.id)}">Reopen support</button></div>` : ""}${canClose ? `<div class="request-detail-actions"><button class="button button-secondary button-small" data-action="close-unconfirmed" data-id="${esc(commitment.id)}">Close as unconfirmed</button><span class="muted small">Support will remain unconfirmed.</span></div>` : ""}</article>`;
}

async function loadCaseAudits(caseId) {
  if (!state.user || !["coordinator", "supervisor"].includes(state.user.role)) return [];
  const result = await api(`/v1/cases/${encodeURIComponent(caseId)}/audits?limit=30`);
  return result;
}

function caseAuditHtml(event) {
  const reason = event.details?.reason;
  const backup = event.details?.backupId;
  const detail = typeof event.available === "boolean" ? (event.available ? "Available for backup" : "Unavailable for backup") : event.previous && event.next ? ["responseWindowHours", "verificationGraceDays", "maxRecoveryAttempts"].filter((key) => event.previous[key] !== event.next[key]).map((key) => ({ responseWindowHours: "Response window", verificationGraceDays: "Confirmation window", maxRecoveryAttempts: "Maximum backup attempts" })[key] + ": " + event.previous[key] + " → " + event.next[key]).join(" · ") : "";
  return `<div class="timeline-item"><div class="timeline-action">${esc(auditLabel(event))}</div><div class="timeline-meta">${esc(dateLabel(event.at))} · ${esc(event.actorId === "system" ? "Automatic recovery" : staffName(event.actorId))}</div>${reason ? `<p class="small">${esc(String(reason).replaceAll("_", " "))}${backup ? " · Backup: " + esc(staffName(backup)) : ""}</p>` : ""}${detail ? `<p class="small">${esc(detail)}</p>` : ""}</div>`;
}

function auditLabel(event) {
  const labels = {
    officer_availability_changed: "Officer availability changed",
    recovery_policy_updated: "Recovery policy updated",
    authorised_human_decision: "Supervisor recorded a decision",
    student_label_updated: "Student-facing label updated",
    case_created: "Support case created",
    commitment_created: "Department support requested",
    commitment_accepted: "Department accepted responsibility",
    commitment_rejected: "Request declined; coordinator retained ownership",
    commitment_negotiated: "Department proposed a date change",
    negotiation_approved: "Coordinator approved new dates",
    negotiation_rejected: "Coordinator kept the current dates",
    support_delivered: "Support marked delivered",
    support_verified: "Student confirmed support",
    support_partial: "Student received part of the support",
    support_not_received: "Student reported that support was still needed",
    support_closed_unconfirmed: "Closed without student confirmation",
    commitment_reopened: "Coordinator reopened support",
    recovery_backup_assigned: "Recovery offered the work to a backup",
    recovery_requires_human_decision: "Recovery needs a supervisor decision",
    commitment_closed_unconfirmed: "Closed without student confirmation",
  };
  return labels[event.action] || event.action?.replaceAll("_", " ") || "Case updated";
}

async function caseDetails(caseId) {
  const row = await api(`/v1/cases/${encodeURIComponent(caseId)}`);
  const audits = loadCaseAudits(caseId).catch(() => null);
  await Promise.allSettled([directory("student"), directory("coordinator"), directory("officer")]);
  const events = await audits;
  const c = row.case;
  const student = state.students?.[c.studentId] || `Student ${String(c.studentId || "").slice(-5)}`;
  const status = statusInfo(c.status, true);
  const commitments = row.commitments || [];
  const activity = events?.items.length
    ? events.items.map(caseAuditHtml).join("")
    : events ? '<p>No recent activity.</p>' : '<p class="notice notice-error">Case activity could not load.</p>';
  const addButton = state.user.role === "coordinator" ? `<button class="button button-primary" data-action="add-commitment" data-case-id="${esc(caseId)}">${svg("plus", 16)} Add commitment</button>` : "";
  return renderShell(`<main class="content">${pageHeader(c.title || "Case details", "", `<button class="button button-secondary" data-action="back-to-cases">${svg("back", 16)} Back to cases</button>${addButton}`, "Case context")}
    <section class="card case-header-card"><div class="card-title-row"><div class="case-header-main"><span class="avatar" aria-hidden="true">${esc(initials(student))}</span><div class="case-header-copy"><h2 style="font-size:27px">${esc(student)} <span class="mono">· ${esc(caseId)}</span></h2><div class="commitment-meta" style="margin-top:3px"><span>Coordinator: ${esc(staffName(c.coordinatorId))}</span>${statusHtml(c.status, true)}</div></div></div>${statusHtml(c.status, true, true)}</div><div class="case-header-summary"><div class="private-note-label">${svg("lock", 13)} &nbsp;Private case note · coordinator and supervisors</div><div>${esc(c.summary || "No coordinator note has been added.")}</div></div></section>
    <div class="case-columns"><section><div class="card-title-row" style="margin:0 0 12px"><div><h2>Department commitments</h2><p class="muted small" style="margin:0">Each commitment has its own owner, timeline and outcome.</p></div>${addButton ? "" : ""}</div><div class="commitment-list">${commitments.map((commitment) => coordinatorCommitmentCard(row, commitment)).join("") || `<div class="empty-state"><div class="empty-icon">${svg("inbox")}</div><h3>No commitments yet</h3><p>Add departmental support to this case when it is ready.</p>${addButton}</div>`}</div></section><aside class="card case-activity"><h2>Case activity</h2><div id="case-audits" class="timeline">${activity}</div>${!events || events.nextCursor ? `<button class="button button-small button-secondary" data-action="more-case-audits" data-id="${esc(caseId)}" data-cursor="${esc(events?.nextCursor)}">${events ? "Load earlier activity" : "Retry activity"}</button>` : ""}</aside></div>
  </main>`, "overview");
}

function recoveryPage() {
  const entries = allCommitments().filter(({ commitment: c }) => needsAttention(c) || (c.state === "pending_response" && (c.lastRecoveryReason || c.authorisedDecisionNote))).sort((a,b) => compareCommitments(a.commitment,b.commitment));
  const canRun = state.user.role === "supervisor";
  const decisions = entries.filter(({ commitment }) => commitment.state === "requires_human_decision");
  const focused = routePath()[1];
  const visible = canRun && state.recoveryFilter === "decisions" && !focused ? decisions : entries;
  const rows = visible.map(({ row, commitment, student, title }) => {
    const human = commitment.state === "requires_human_decision";
    const prior = (commitment.attemptedOwnerIds || []).map(staffName);
    const reasons = { rejected: "Department declined the request", response_overdue: "Response deadline passed", delivery_overdue: "Delivery deadline passed", negotiation_review_overdue: "Date proposal is waiting for review" };
    const proposed = commitment.state === "pending_response" && (commitment.recoveryAttempts || commitment.authorisedDecisionNote) ? commitment.proposedOwnerId : "";
    return `<article class="recovery-item" id="recovery-${esc(commitment.id)}" tabindex="-1"><div class="card-title-row"><div><div class="status status-${human ? "indigo" : "red"}"><span class="status-icon"></span>${human ? "Authorised review required" : "Needs follow-up"}</div><h3 style="margin-top:7px">${esc(student)} · ${esc(commitment.studentLabel || title)}</h3><div class="commitment-meta"><span>Case ${esc(row.case.id)}</span><span>Department ${esc(commitment.targetDepartmentId)}</span></div></div>${caseLink(row.case.id, "Open case")}</div><div class="recovery-chain"><div class="chain-card"><span class="chain-number">1</span><h3>Current owner</h3><div class="muted small">${commitment.currentOwnerId === state.user.id ? "You remain responsible" : esc(staffName(commitment.currentOwnerId))}</div></div><div class="chain-card${proposed ? " active" : ""}"><span class="chain-number">2</span><h3>${human ? "Recovery stopped" : proposed ? "Backup offered" : "Backup not yet offered"}</h3><div class="muted small">${human ? "No more automatic retries" : esc(proposed ? staffName(proposed) : "Review the commitment")}</div></div><div class="chain-card"><span class="chain-number">3</span><h3>${human ? "Supervisor decision" : "Next action"}</h3><div class="muted small">${human ? "Choose an available same-department officer" : esc(untilLabel(deadlineFor(commitment)))}</div></div></div><p class="small">${esc(reasons[commitment.lastRecoveryReason] || commitment.lastRecoveryReason?.replaceAll("_", " ") || statusInfo(commitment.state).label)} · ${Math.max(0, (commitment.maxRecoveryAttempts ?? 0) - (commitment.recoveryAttempts ?? 0))} automatic attempts remaining</p>${prior.length ? `<p class="small">Previously offered to: ${esc(prior.join(", "))}</p>` : ""}${commitment.authorisedDecisionNote ? `<p class="small">Supervisor decision: ${esc(commitment.authorisedDecisionNote)}</p>` : ""}${statusHtml(commitment.state, false, true)}${human && canRun ? `<div class="form-actions"><button class="button button-primary button-small" data-action="authorised-reassign" data-id="${esc(commitment.id)}" data-department="${esc(commitment.targetDepartmentId)}">Record authorised reassignment</button></div>` : human ? `<p class="muted small" style="margin:11px 0 0">A supervisor must make and record the next decision. The current owner remains responsible while the request is reviewed.</p>` : ""}</article>`;
  }).join("");
  const runButton = canRun ? `<button class="button button-primary" data-action="run-recovery">${svg("refresh", 16)} Run recovery check</button>` : "";
  const heading = canRun && state.recoveryFilter === "decisions" && !focused ? "Decisions needed" : "Recovery & resolution";
  const filters = canRun ? `<div class="segmented" role="group" aria-label="Recovery queue"><button type="button" class="segment${visible === decisions ? " active" : ""}" aria-pressed="${visible === decisions}" data-action="recovery-filter" data-filter-value="decisions">Decisions needed (${decisions.length})</button><button type="button" class="segment${visible === entries ? " active" : ""}" aria-pressed="${visible === entries}" data-action="recovery-filter" data-filter-value="all">All recovery (${entries.length})</button></div>` : "";
  return renderShell(`<main class="content">${pageHeader(heading, "See what failed, who owns the work, and what to do next.", runButton, canRun ? "Supervisor workspace" : "Coordinator workspace")}${filters}
    <div class="callout" style="margin-bottom:15px"><div class="callout-title">Accountability stays visible</div><div class="muted small">A backup request does not transfer ownership. Responsibility changes only after the invited officer accepts.</div></div>
    ${isLocalEmulator() ? `<p class="notice" id="recovery-watcher" role="status">${esc(recoveryWatcherMessage())}</p>` : ""}<div class="recovery-items">${rows || `<div class="empty-state"><div class="empty-icon">${svg("check")}</div><h3>No recovery items need attention</h3><p>Declined, overdue and supervisor-review items will appear here when the recovery process identifies them.</p>${runButton}</div>`}</div>${casePageFooter()}
  </main>`, "recovery");
}

function notificationsPage() {
  const role = state.user.role;
  const destination = (item) => {
    if (item.intakeId) return ["intake", item.intakeId];
    if (role === "officer") return ["requests", item.commitmentId];
    if (role === "student") return ["support", item.commitmentId];
    if (["human_decision_required", "recovery_assignment", "negotiation_review_overdue"].includes(item.type)) return ["recovery", item.commitmentId];
    return ["case", item.caseId, item.commitmentId];
  };
  const labels = {
    intake_submitted: "A student sent a private support request",
    intake_in_review: "Your support request is being reviewed",
    intake_resolved: "Your support request was answered",
    intake_message: "There is a new message on a support request",
    intake_case_opened: "A coordinator opened a case for your request",
    support_ready_for_verification: "Please confirm the support you received",
    support_marked_partial: "The student received part of the support",
    support_not_received: "The student still needs this support",
    support_label_updated: "A support arrangement was updated",
    support_closed_unconfirmed: "Support closed without confirmation",
    human_decision_required: "Supervisor review is needed",
    authorised_reassignment: "A supervisor requested a handover",
    authorised_human_decision: "A supervisor recorded a decision",
    negotiation_review_overdue: "A proposed change is overdue for review",
    commitment_reopened: "Support has been reopened",
    commitment_proposed: "A coordinator requested your support",
    commitment_accepted: "A department accepted the support request",
    commitment_rejected: "A department could not take the request",
    commitment_negotiated: "A department proposed a change",
    negotiation_approved: "The proposed dates were approved",
    negotiation_rejected: "The current dates were kept",
    support_delivered: "Support was marked delivered",
    support_verified: "The student confirmed support",
    support_partial: "The student asked for follow-up",
    recovery_assignment: "A backup handover was requested",
    recovery_human_decision: "Supervisor review is needed",
  };
  const rows = state.notifications.map((item) => `<article class="card card-flat" style="display:flex;align-items:flex-start;justify-content:space-between;gap:15px"><div><div class="status ${item.readAt ? "status-muted" : "status-indigo"}"><span class="status-icon"></span>${item.readAt ? "Earlier update" : "New update"}</div><h3 style="margin-top:5px">${esc(labels[item.type] || item.type?.replaceAll("_", " ") || "Case update")}</h3><p class="muted small">${esc(dateLabel(item.createdAt))} · ${item.intakeId ? "Private support request" : item.caseId ? "Case " + esc(item.caseId) : "Workspace update"}</p>${(item.caseId || item.intakeId) ? `<a class="text-link" href="#/${destination(item).filter(Boolean).map(encodeURIComponent).join("/")}">Open ${role === "student" ? "support" : role === "officer" ? "request" : "update"}</a>` : ""}</div>${!item.readAt ? `<button class="button button-small button-secondary" data-action="mark-read" data-id="${esc(item.id)}">Mark read</button>` : ""}</article>`).join("");
  return renderShell(`<main class="content">${pageHeader("Notifications", "Updates about your work and support requests.", "", "Your inbox")}<section class="card-grid">${rows || `<div class="empty-state"><div class="empty-icon">${svg("bell")}</div><h3>You’re all caught up</h3><p>New CareRelay updates will appear here.</p></div>`}</section>${state.nextNotificationCursor ? `<div class="form-actions"><button class="button button-secondary" data-action="load-notifications">Load earlier updates</button></div>` : ""}</main>`, "notifications");
}

async function settingsPage() {
  let policyBlock = "";
  if (state.user.role === "supervisor") {
    if (!state.policy) state.policy = await api("/v1/policy");
    policyBlock = `<section class="card"><h2>Recovery policy</h2><p class="muted">These values guide future support requests. Existing commitments keep the retry cap set when they were created.</p><form data-form="policy"><div class="form-grid"><div class="form-field"><label for="responseWindowHours">Response window (hours)</label><input class="form-control" type="number" id="responseWindowHours" name="responseWindowHours" min="1" max="168" value="${esc(state.policy.responseWindowHours)}" required /></div><div class="form-field"><label for="verificationGraceDays">Student confirmation window (days)</label><input class="form-control" type="number" id="verificationGraceDays" name="verificationGraceDays" min="1" max="90" value="${esc(state.policy.verificationGraceDays)}" required /></div><div class="form-field"><label for="maxRecoveryAttempts">Maximum backup attempts</label><input class="form-control" type="number" id="maxRecoveryAttempts" name="maxRecoveryAttempts" min="0" max="5" value="${esc(state.policy.maxRecoveryAttempts)}" required /></div></div><p class="form-error"></p><div class="form-actions"><button class="button button-primary" type="submit">Save policy</button></div></form><div class="divider"></div><h3>Administrative activity</h3><p class="muted small">Policy and officer-availability changes are recorded for authorised review.</p><button class="button button-secondary button-small" data-action="view-system-audit">View recent audit</button><div id="system-audits" class="timeline" style="margin-top:14px"></div></section>`;
  }
  if (state.user.role === "officer") {
    policyBlock = `<section class="card"><h2>My availability</h2><p class="muted">When unavailable, you will not be selected as an automatic backup. Requests already assigned to you remain visible.</p><form data-form="availability"><label class="availability-control"><input type="checkbox" name="available" ${state.user.available !== false ? "checked" : ""} /><span><strong>I’m available for backup requests</strong><span class="muted small" style="display:block">You can change this whenever your capacity changes.</span></span></label><p class="form-error"></p><div class="form-actions"><button class="button button-primary" type="submit">Save availability</button></div></form></section>`;
  }
  if (isLocalEmulator() && state.user.role === "supervisor") {
    const time = dateValue(state.clock) || new Date();
    policyBlock += `<section class="card"><h2>Demo clock</h2><p class="muted">Advance the local synthetic clock to demonstrate overdue work. This control is available only in local emulator mode.</p><form data-form="clock"><div class="form-field"><label for="demo-time">Set demo time</label><input class="form-control" type="datetime-local" id="demo-time" name="time" value="${esc(toLocalInput(time))}" required /></div><p class="form-error"></p><div class="form-actions"><button class="button button-secondary" type="submit">Update demo clock</button></div></form></section>`;
  }
  return renderShell(`<main class="content">${pageHeader("Settings", "Keep your profile and local workflow controls up to date.", "", "Workspace settings")}<div class="card-grid">${policyBlock || `<section class="card"><h2>Your account</h2><div class="user-chip"><span class="avatar" aria-hidden="true">${esc(initials(state.user.displayName))}</span><div><strong>${esc(state.user.displayName)}</strong><div class="muted small">${esc(friendlyRole(state.user.role))}</div></div></div><p class="muted small" style="margin:14px 0 0">Account access is managed by your CareRelay administrator.</p></section>`}</div></main>`, "settings");
}

function toLocalInput(value) {
  const date = dateValue(value) || new Date();
  const adjusted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return adjusted.toISOString().slice(0, 16);
}

function defaultDeadlines() {
  const base = dateValue(state.clock) || new Date();
  return { response: toLocalInput(new Date(base.getTime() + (state.policy?.responseWindowHours || 24) * 3600000)), delivery: toLocalInput(new Date(base.getTime() + Math.max(120, (state.policy?.responseWindowHours || 24) + 24) * 3600000)) };
}

function formCommitmentFields() {
  const dates = defaultDeadlines();
  return `<div class="form-field"><label for="studentLabel">Student-facing support label</label><input class="form-control" id="studentLabel" name="studentLabel" maxlength="120" required placeholder="e.g. Counselling appointment" /><span class="field-hint">This label is visible to the student. Keep it clear and non-sensitive.</span></div><div class="form-field"><label for="supportInstructions">Instructions for the department</label><textarea class="form-control" id="supportInstructions" name="supportInstructions" maxlength="1000" required placeholder="Describe the specific support being requested"></textarea><span class="field-hint">Only the assigned department can see these instructions.</span></div><div class="form-grid"><div class="form-field"><label for="targetDepartmentId">Department</label><select class="form-control" id="targetDepartmentId" name="targetDepartmentId" required><option value="">Choose a department…</option></select></div><div class="form-field"><label for="proposedOwnerId">Department officer</label><select class="form-control" id="proposedOwnerId" name="proposedOwnerId" required disabled><option value="">Choose an officer…</option></select></div><div class="form-field"><label for="responseDueAt">Response due</label><input class="form-control" type="datetime-local" id="responseDueAt" name="responseDueAt" required value="${esc(dates.response)}" /></div><div class="form-field"><label for="deliveryDueAt">Support due</label><input class="form-control" type="datetime-local" id="deliveryDueAt" name="deliveryDueAt" required value="${esc(dates.delivery)}" /></div></div><p class="field-hint">Dates use ${esc(Intl.DateTimeFormat().resolvedOptions().timeZone || "your browser time zone")}.</p>`;
}

function openDialog(title, description, body, id = "") {
  dialog.innerHTML = `<div class="dialog-body"><div class="dialog-header"><div><p class="eyebrow">${esc(description || "CareRelay action")}</p><h2 id="dialog-title">${esc(title)}</h2></div><button type="button" class="dialog-close" data-dialog-close aria-label="Close dialog">×</button></div><div class="dialog-scroll">${body}</div></div>`;
  dialog.dataset.contextId = id;
  dialog.showModal();
}

async function hydrateCommitmentSelects(form) {
  const studentSelect = form.querySelector('[name="studentId"]');
  const submit = form.querySelector('[type="submit"]');
  if (submit) submit.disabled = true;
  const retry = form.querySelector("[data-directory-retry]");
  retry.hidden = true;
  setFormError(form, "");
  try {
    const [students, officers, policy] = await Promise.all([
      studentSelect ? directory("student") : Promise.resolve([]),
      directory("officer"),
      api("/v1/policy"),
    ]);
    if (!form.isConnected || !dialog.open) return;
    state.policy = policy;
    if (!form.dataset.editedDates) {
      const dates = defaultDeadlines();
      form.elements.responseDueAt.value = dates.response;
      form.elements.deliveryDueAt.value = dates.delivery;
    }
    if (studentSelect) studentSelect.innerHTML = `<option value="">Choose a student…</option>${students.map((person) => `<option value="${esc(person.id)}">${esc(person.displayName)}</option>`).join("")}`;
    const departmentSelect = form.querySelector('[name="targetDepartmentId"]');
    const officerSelect = form.querySelector('[name="proposedOwnerId"]');
    const availableOfficers = officers.filter((person) => person.available !== false);
    const departments = [...new Set(availableOfficers.map((person) => person.departmentId).filter(Boolean))].sort();
    if (departmentSelect) departmentSelect.innerHTML = `<option value="">Choose a department…</option>${departments.map((department) => `<option value="${esc(department)}">${esc(departmentLabel(department))}</option>`).join("")}`;
    if (officerSelect) {
      departmentSelect.onchange = () => {
        const matching = availableOfficers.filter((person) => person.departmentId === departmentSelect.value);
        officerSelect.innerHTML = `<option value="">Choose an officer…</option>${matching.map((person) => `<option value="${esc(person.id)}">${esc(person.displayName)}</option>`).join("")}`;
        officerSelect.disabled = matching.length === 0;
        submit.disabled = officerSelect.disabled || Boolean(studentSelect && !students.length);
      };
      departmentSelect.onchange();
    }
    if (studentSelect && !students.length) setFormError(form, "No student accounts were found in the local demo directory.");
    else if (!availableOfficers.length) setFormError(form, "No available department officers were found. Update an officer’s availability, then reopen this form.");
  } catch (error) {
    if (form.isConnected) setFormError(form, safeMessage(error));
  }
  if (form.isConnected) retry.hidden = !form.querySelector(".form-error")?.textContent;
}

function departmentLabel(value = "") {
  return String(value).replaceAll("-", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()) || "Department";
}

function newCaseDialog() {
  const body = `<form data-form="create-case" novalidate><div class="form-field"><label for="studentId">Student</label><select class="form-control" id="studentId" name="studentId" required><option value="">Loading students…</option></select></div><div class="form-field"><label for="caseTitle">Case title</label><input class="form-control" id="caseTitle" name="title" maxlength="120" required placeholder="e.g. Exam pressure and wellbeing support" /></div><div class="form-field"><label for="caseSummary">Coordinator-only context</label><textarea class="form-control" id="caseSummary" name="summary" maxlength="2000" required placeholder="Share only the context necessary to coordinate support."></textarea><span class="field-hint">This private note is hidden from department and student views.</span></div><div class="divider"></div><h3>First department commitment</h3>${formCommitmentFields()}<p class="form-error" role="alert"></p><button type="button" class="button button-secondary" data-directory-retry hidden>Retry choices</button><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Create case</button></div></form>`;
  openDialog("Create a support case", "Coordinator workspace", body);
  void hydrateCommitmentSelects(dialog.querySelector("form"));
}

function addCommitmentDialog(caseId) {
  const body = `<form data-form="add-commitment" data-case-id="${esc(caseId)}" novalidate>${formCommitmentFields()}<p class="form-error" role="alert"></p><button type="button" class="button button-secondary" data-directory-retry hidden>Retry choices</button><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Add commitment</button></div></form>`;
  openDialog("Add a department commitment", `Case ${caseId}`, body, caseId);
  void hydrateCommitmentSelects(dialog.querySelector("form"));
}

function openWorkflowForm(title, description, kind, id, fields, label) {
  const form = `<form data-form="${esc(kind)}" data-id="${esc(id)}"><p>${esc(description)}</p>${fields}<p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">${esc(label)}</button></div></form>`;
  openDialog(title, "CareRelay action", form, id);
}

function actionDialog(kind, id) {
  if (kind === "reject") openDialog("Decline this request", "The current owner remains responsible", `<form data-form="reject" data-id="${esc(id)}"><div class="form-field"><label for="declineReason">Reason for declining</label><textarea class="form-control" id="declineReason" name="reason" maxlength="1000" required placeholder="Briefly explain why you cannot take this request."></textarea></div><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-danger" type="submit">Decline request</button></div></form>`, id);
  if (kind === "negotiate") openDialog("Propose a change", "The coordinator reviews your request", `<form data-form="negotiate" data-id="${esc(id)}"><div class="form-field"><label for="changeNote">What needs to change?</label><textarea class="form-control" id="changeNote" name="note" maxlength="1000" required placeholder="Explain the adjustment you need."></textarea></div><div class="form-grid"><div class="form-field"><label for="newResponseAt">Suggested response date (optional)</label><input class="form-control" type="datetime-local" id="newResponseAt" name="response" /></div><div class="form-field"><label for="newDeliveryAt">Suggested support date (optional)</label><input class="form-control" type="datetime-local" id="newDeliveryAt" name="delivery" /></div></div><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Send proposal</button></div></form>`, id);
  if (kind === "deliver") openDialog("Record support delivered", "The student will be asked to confirm", `<form data-form="deliver" data-id="${esc(id)}"><div class="form-field"><label for="deliveryProof">Short delivery record</label><textarea class="form-control" id="deliveryProof" name="proof" maxlength="1000" required placeholder="Record what was provided. Do not include unnecessary sensitive detail."></textarea></div><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Mark delivered</button></div></form>`, id);
  if (kind === "reopen") openDialog("Reopen this support", "The earlier outcome remains in the audit history", `<form data-form="reopen" data-id="${esc(id)}"><div class="form-field"><label for="reopenNote">Why does this need follow-up?</label><textarea class="form-control" id="reopenNote" name="note" maxlength="1000" required placeholder="Record the follow-up needed."></textarea></div><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Reopen support</button></div></form>`, id);
  if (kind === "decision") openDialog("Record a human decision", "Recovery is at its automatic limit", `<form data-form="decision" data-id="${esc(id)}"><div class="form-field"><label for="newOwnerId">Available officer in this department</label><select class="form-control" id="newOwnerId" name="newOwnerId" required><option value="">Loading officers…</option></select></div><div class="form-field"><label for="decisionNote">Reason for this decision</label><textarea class="form-control" id="decisionNote" name="note" maxlength="1000" required placeholder="Explain why this reassignment is authorised."></textarea></div><p class="form-hint">The new officer becomes responsible only after accepting the request.</p><p class="form-error" role="alert"></p><div class="form-actions"><button class="button button-secondary" type="button" data-dialog-close>Cancel</button><button class="button button-primary" type="submit">Record decision</button></div></form>`, id);
}

function urgentHelpHref() {
  try {
    const url = new URL(config.support?.urgentHelpUrl);
    if (url.protocol === "https:") return esc(url.href);
  } catch { /* The local demo has an internal urgent-help information page. */ }
  return "#/help";
}

function serviceAvailability() {
  const { monitoringHours, responseAim } = config.support || {};
  const details = [monitoringHours && "Requests are monitored " + monitoringHours + ".", responseAim && "Response aim: " + responseAim + "."].filter(Boolean);
  return details.length ? details.join(" ") : "This demo has no published monitoring hours or response time.";
}

function supportHelpPage() {
  const link = urgentHelpHref();
  const page = `<main class="student-page" id="main-content">${pageHeader("Urgent help", "CareRelay is for routine support requests.")}<section class="notice"><h2>Use your university’s official urgent support routes</h2><p>For time-sensitive support, use the official campus safety or urgent support page for your institution.</p>${link !== "#/help" ? `<a class="button button-primary" href="${link}">Open campus urgent support</a>` : '<p>This local demo has no campus urgent contact configured.</p>'}</section><p class="form-actions"><a class="button button-secondary" href="#/support">Back to My support</a></p></main>`;
  return state.user ? renderShell(page, "help") : page;
}

const intakeQueues = { new: "New requests", reply: "Waiting for my reply", in_progress: "In progress", handled: "Handled" };

function waitingAge(value) {
  const date = dateValue(value);
  if (!date) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - date.getTime()) / 60000));
  if (minutes < 1) return "Waiting less than a minute";
  if (minutes < 60) return "Waiting " + minutes + " min";
  const hours = Math.floor(minutes / 60);
  return "Waiting " + (hours < 24 ? hours + " hr" : Math.floor(hours / 24) + " d");
}

async function intakeQueuePanel(selectedId, cursor) {
  const query = new URLSearchParams({ queue: state.intakeQueue, ...(cursor ? { cursor } : {}) });
  const result = await api("/v1/intake?" + query);
  const tabs = Object.entries(intakeQueues).map(([key,label]) => `<button class="segment${state.intakeQueue === key ? " active" : ""}" type="button" data-action="intake-queue" data-queue="${key}" aria-pressed="${state.intakeQueue === key}">${label}</button>`).join("");
  const rows = result.items.map((item) => `<li><a class="queue-request" href="#/intake/${encodeURIComponent(item.id)}"${selectedId === item.id ? ' aria-current="page"' : ""}><strong>${esc(item.title)}</strong><span class="table-secondary">${esc(item.ownerName || "Unassigned")} · ${esc(waitingAge(item.waitingSince) || intakeStates[item.status])}</span></a></li>`).join("");
  return `<aside class="intake-queue" aria-label="Student intake queue"><div class="segmented" role="group" aria-label="Filter intake queue">${tabs}</div><h2>${esc(intakeQueues[state.intakeQueue])}</h2>${rows ? `<ul class="queue-list">${rows}</ul>` : "<p class=\"muted\">This queue is clear.</p>"}${result.nextCursor ? `<a class="text-link" href="#/intake/page/${encodeURIComponent(result.nextCursor)}">More requests</a>` : ""}</aside>`;
}
const intakeStates = { submitted: "Submitted", in_review: "In review", case_opened: "Case opened", resolved: "Answered" };

async function intakePage(id) {
  const staff = state.user.role === "coordinator";
  const back = '<a class="button button-secondary" href="#/intake">All requests</a>';
  const refresh = `<button type="button" class="button button-secondary" data-action="retry-route" data-route="${esc(location.hash)}">Refresh updates</button>`;
  if (!id || id === "page") {
    const cursor = id === "page" ? routePath()[2] : null;
    if (staff) {
      const queue = await intakeQueuePanel(null, cursor);
      return renderShell(`<main class="content">${pageHeader("Student intake", "Review requests and reply privately.", refresh)}<div class="intake-workspace">${queue}<section class="intake-detail"><h2>Choose a request</h2><p>Open a request to read the conversation, reply, or create a linked case.</p></section></div></main>`, "intake");
    }
    const page = await api("/v1/intake" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
    const rows = page.items.map((item) => `<article class="card intake-card"><div><h2><a href="#/intake/${encodeURIComponent(item.id)}">${esc(item.title)}</a></h2><p class="muted small">Updated ${esc(dateLabel(item.updatedAt))}</p></div><span class="status status-indigo">${esc(intakeStates[item.status])}</span></article>`).join("");
    const action = staff ? "" : '<button class="button button-primary" data-action="new-intake">Request support</button>';
    const pages = `<div class="form-actions">${cursor ? back : ""}${page.nextCursor ? `<a class="button button-secondary" href="#/intake/page/${encodeURIComponent(page.nextCursor)}">Older requests</a>` : ""}</div>`;
    const title = staff ? "Student intake" : "My support requests";
    const subtitle = staff ? "Review new requests and reply privately to students." : "Track your requests and send private messages to a coordinator.";
    return renderShell(`<main class="content">${pageHeader(title, subtitle, action + refresh)}<section aria-label="Support requests">${rows || `<div class="card"><h2>No requests yet</h2><p>${staff ? "New requests assigned to you appear here." : "Use Request support to tell a coordinator what you need."}</p></div>`}</section>${pages}</main>`, "intake");
  }
  const [request, queue] = await Promise.all([api("/v1/intake/" + encodeURIComponent(id)), staff ? intakeQueuePanel(id) : ""]);
  const contact = request.contactName || (staff ? "Student" : "Awaiting a coordinator");
  const status = intakeStates[request.status];
  const caseLinkFor = (id, label) => id ? `<p><a class="text-link" href="#/${staff ? "case/" : "support/case/"}${encodeURIComponent(id)}">${label}</a></p>` : "";
  let actions = "";
  if (staff && request.status === "submitted") actions = `<button class="button button-primary" data-action="review-intake" data-id="${esc(id)}">Start review</button>`;
  if (staff && request.status === "in_review") actions = `<button class="button button-primary" data-action="convert-intake" data-id="${esc(id)}" data-title="${esc(request.title)}">Open a case</button><button class="button button-secondary" data-action="resolve-intake" data-id="${esc(id)}">Mark answered</button>`;
  const messages = request.messages.map((message) => `<li class="intake-message"><div class="small muted">${message.from === "coordinator" ? "Coordinator" : "Student"} · ${esc(dateLabel(message.at))}</div><p>${esc(message.text)}</p></li>`).join("");
  const reply = staff && request.status === "submitted" ? '<p>Start review before sending a reply.</p>' : `<form data-form="intake-message" data-error-summary novalidate data-id="${esc(id)}"><div class="form-field"><label for="intake-reply">Private reply</label><textarea class="form-control" id="intake-reply" name="text" maxlength="2000" required></textarea></div><p class="form-error" role="alert"></p><button type="submit" class="button button-primary">Send private reply</button></form>`;
  const receipt = !staff && request.status === "submitted" ? `<section class="student-next" aria-labelledby="receipt-heading"><h2 id="receipt-heading">Request sent</h2><p>Reference <strong>${esc(id.slice(0, 12).toUpperCase())}</strong></p><p>${request.contactName ? esc(request.contactName) + " will review your request." : "A coordinator will review your request."} ${esc(serviceAvailability())}</p><p>Return here through <a class="text-link" href="#/intake">My requests</a> to check progress or add a reply.</p></section>` : "";
  return renderShell(`<main class="content">
    ${staff ? pageHeader("Student intake", "", back) : ""}<div class="${staff ? "intake-workspace intake-selected" : "student-receipt"}">${queue}<section class="intake-detail" aria-label="Request details">
    ${(staff ? detailHeader : pageHeader)(request.title, "Request receipt " + id.slice(0, 12).toUpperCase(), back + refresh + actions, staff ? "Student intake" : "Private support request")}
    ${receipt}<div class="card"><p><strong>Status:</strong> ${esc(status)}</p><p><strong>${staff ? "Student" : "Coordinator"}:</strong> ${esc(contact)}</p><p class="small muted">Submitted ${esc(dateLabel(request.createdAt))}</p>
    ${request.caseContext ? `<div class="linked-case-context"><strong>${esc(request.caseContext.title)}</strong> ${statusHtml(request.caseContext.status, true)}</div>` : ""}${caseLinkFor(request.caseId, "Open the linked case")}${caseLinkFor(request.relatedCaseId, "View the case this request is about")}
    <h2>Original request</h2><p class="intake-text">${esc(request.description)}</p><p class="field-hint">Only you and the coordinator handling this request can read the private conversation. An available coordinator can review requests awaiting assignment.</p></div>
    <section class="card intake-thread" aria-labelledby="intake-thread-heading"><h2 id="intake-thread-heading">Private conversation</h2>${messages ? `<ol class="intake-messages">${messages}</ol>` : "<p>No replies yet.</p>"}${reply}</section>
    </section></div></main>`, "intake");
}

function newIntakeDialog(caseId) {
  const body = `<form data-form="new-intake" data-error-summary novalidate data-case-id="${esc(caseId)}"><p><a class="text-link urgent-link" href="${urgentHelpHref()}" target="_blank" rel="noopener">Urgent help (opens a new tab)</a></p><p>Your request is private to you and the coordinator handling it. A coordinator may share the details a department needs to provide support. The original conversation stays private.</p><p class="field-hint">${esc(serviceAvailability())}</p><div class="form-field"><label for="intake-title">Subject</label><input class="form-control" id="intake-title" name="title" maxlength="120" required /></div><div class="form-field"><label for="intake-description">What can we help with?</label><textarea class="form-control" name="description" id="intake-description" maxlength="3000" required></textarea><p class="field-hint">Share only the details the coordinator needs to help you.</p></div><p class="form-error" role="alert"></p><div class="form-actions"><button type="submit" class="button button-primary">Submit private request</button><button type="button" data-dialog-close class="button button-secondary">Cancel</button></div></form>`;
  openDialog(caseId ? "Contact your coordinator" : "Request support", "Private student intake", body);
}

function convertIntakeDialog(id, title) {
  const body = `<form data-form="convert-intake" data-error-summary data-id="${esc(id)}" novalidate><p>The case is linked to this student automatically. Share only the information the department needs to act.</p><div class="form-field"><label for="intake-case-title">Case title</label><input class="form-control" id="intake-case-title" name="title" value="${esc(title)}" maxlength="120" required /></div><div class="form-field"><label for="intake-case-summary">Private case context</label><textarea class="form-control" id="intake-case-summary" name="summary" maxlength="2000" required></textarea></div><h3>First department commitment</h3>${formCommitmentFields()}<p role="alert" class="form-error"></p><button class="button button-secondary" type="button" data-directory-retry hidden>Retry choices</button><div class="form-actions"><button type="button" data-dialog-close class="button button-secondary">Cancel</button><button type="submit" class="button button-primary">Create linked case</button></div></form>`;
  openDialog("Open a case from this request", "Coordinator review", body);
  void hydrateCommitmentSelects(dialog.querySelector("form"));
}

async function saveIntakeForm(kind, form, values) {
  const path = "/v1/intake/" + encodeURIComponent(form.dataset.id || "");
  if (kind === "new-intake") {
    const submitted = await postCreate("/v1/intake", { title: values.title.trim(), description: values.description.trim(), ...(form.dataset.caseId ? { relatedCaseId: form.dataset.caseId } : {}) });
    if (!form.isConnected) return;
    dialog.close();
    showToast("Private request submitted.");
    go("intake/" + encodeURIComponent(submitted.id));
  } else if (kind === "resolve-intake") {
    await api(path + "/resolve", { method: "POST" });
    if (form.isConnected) { dialog.close(); showToast("Request marked answered."); await renderRoute(); }
  } else if (kind === "intake-message") {
    await postCreate(path + "/messages", { text: values.text.trim() });
    if (form.isConnected) { showToast("Private reply sent."); await renderRoute(); }
  } else {
    await postCreate(path + "/convert", { title: values.title.trim(), summary: values.summary.trim(), commitments: [commitmentFromForm(values)] });
    if (!form.isConnected) return;
    dialog.close();
    showToast("Linked case created.");
    await renderRoute();
  }
}

function currentRouteName() {
  const [name] = routePath();
  if (name === "case") return "case";
  if (["home", ""].includes(name)) return homeFor(state.user?.role);
  return name;
}

async function fetchRouteContent(name, id) {
  if (name === "overview") {
    const version = routeRenderVersion;
    const result = await api("/v1/case-workspace");
    if (version !== routeRenderVersion) return "";
    state.cases = result.items;
    state.workspaceStaff = result.staff || {};
    state.nextCaseCursor = null;
    return overviewRoute();
  }
  if (name === "intake") return await intakePage(id);
  if (name === "help") return supportHelpPage();
  if (name === "support") {
    const caseId = routePath()[2];
    if (id === "case" && caseId) {
      const version = routeRenderVersion;
      const view = await api("/v1/cases/" + encodeURIComponent(caseId));
      if (version !== routeRenderVersion) return "";
      state.cases = [view]; state.nextCaseCursor = null; state.missingCases = 0;
    } else await loadCases(id);
    if (state.user.role !== "student") return overviewRoute();
    return renderShell(studentSupport(), "support");
  }
  if (name === "requests") {
    if (id && !state.cases.some(({ commitments }) => commitments.some((item) => item.id === id))) state.officerFilter = "all";
    await loadCases(id);
    return state.user.role === "officer" ? officerRequests() : overviewRoute();
  }
  if (name === "case") {
    if (!id) throw new ApiError("Choose a case to open.", 400);
    return await caseDetails(id);
  }
  if (name === "recovery") {
    if (!["coordinator", "supervisor"].includes(state.user.role)) { go(homeFor(state.user.role)); return ""; }
    const version = routeRenderVersion;
    const [workspace, watcher] = await Promise.all([api("/v1/case-workspace"), isLocalEmulator() ? api("/v1/demo/recovery-status").catch(() => null) : null]);
    if (version !== routeRenderVersion) return "";
    state.cases = workspace.items;
    state.workspaceStaff = workspace.staff || {};
    state.nextCaseCursor = null;
    state.missingCases = 0;
    state.recoveryWatcher = watcher;
    return recoveryPage();
  }
  if (name === "notifications") {
    const result = await api("/v1/notifications?limit=50");
    state.notifications = result.notifications || [];
    state.nextNotificationCursor = result.nextCursor;
    return notificationsPage();
  }
  if (name === "settings") {
    if (!["supervisor", "officer"].includes(state.user.role)) return overviewRoute();
    return await settingsPage();
  }
  go(homeFor(state.user.role));
  return listLoading();
}

async function renderRoute() {
  state.menuOpen = false;
  const renderVersion = ++routeRenderVersion;
  const routeHash = location.hash;
  const isCurrentRender = () => renderVersion === routeRenderVersion && routeHash === location.hash;
  const [rawName, id, commitmentId] = routePath();
  if (!hasSession()) {
    if (rawName === "help") { app.innerHTML = supportHelpPage(); focusMain(); return; }
    showLogin();
    return;
  }
  if (!state.user) {
    app.innerHTML = listLoading("Checking your account");
    try {
      const user = await api("/v1/me");
      if (!isCurrentRender()) return;
      state.user = user;
      state.clock = state.user.serverTime || new Date().toISOString();
    } catch (error) {
      if (!isCurrentRender()) return;
      if (error.status === 401) signOut();
      if (!hasSession()) showLogin(safeMessage(error));
      else app.innerHTML = pageError("Could not check your account", error, rawName);
      return;
    }
  }
  const name = ["home", ""].includes(rawName) ? homeFor(state.user.role) : rawName;
  if (["student"].includes(state.user.role) && !["support", "notifications", "intake", "help"].includes(name)) { go("support"); return; }
  if (state.user.role === "officer" && !["requests", "notifications", "settings"].includes(name)) { go("requests"); return; }
  if (name === "intake" && !["student", "coordinator"].includes(state.user.role)) { go(homeFor(state.user.role)); return; }
  app.innerHTML = renderShell(listLoading(), name);
  void refreshUnread();
  let routeTimeout;
  const routeDeadline = new Promise((_, reject) => {
    routeTimeout = window.setTimeout(() => reject(new ApiError(
      "This workspace view did not finish loading within 25 seconds. Check that the Auth, Functions, and Firestore emulators are running, then retry.",
      0,
      "route-timeout",
    )), ROUTE_LOAD_TIMEOUT_MS);
  });
  try {
    const load = async () => {
      try {
        const profile = await api("/v1/me");
        if (!isCurrentRender()) return "";
        state.clock = profile.serverTime;
        state.user.available = profile.available;
      } catch { if (!isCurrentRender()) return ""; }
      return fetchRouteContent(name, id);
    };
    const content = await Promise.race([load(), routeDeadline]);
    if (isCurrentRender()) {
      app.innerHTML = content;
      const targetId = name === "case" && commitmentId ? "commitment-" + commitmentId : ["support", "recovery"].includes(name) && id ? name + "-" + id : null;
      if (name === "intake" && commitmentId === "reply" && document.querySelector("#intake-reply")) document.querySelector("#intake-reply").focus();
      else focusMain(targetId && document.getElementById(targetId) || undefined);
      void refreshUnread();
      if (["overview", "recovery"].includes(name)) hydrateStudentNamesInBackground(renderVersion, routeHash);
    }
  } catch (error) {
    if (!isCurrentRender()) return;
    if (error instanceof ApiError && error.status === 401) {
      clearWorkspaceState();
      showLogin(error.message);
      return;
    }
    routeRenderVersion += 1;
    const title = name === "case" ? "Case details" : ({ overview: "Cases overview", requests: "My requests", recovery: "Recovery & resolution", support: "My support", notifications: "Notifications", settings: "Settings", intake: "Support requests" })[name] || "CareRelay";
    const retryRoute = routeHash || name;
    try {
      app.innerHTML = renderShell(pageError(title, error, retryRoute), name);
    } catch {
      app.innerHTML = `<main class="content" id="main-content"><h1>${esc(title)}</h1><div class="notice notice-error" role="alert">${esc(safeMessage(error))}</div><button class="button button-secondary" type="button" data-action="retry-route" data-route="${esc(retryRoute)}">Try again</button></main>`;
    }
  } finally {
    window.clearTimeout(routeTimeout);
  }
}

function navigateAfterSignIn() {
  const home = homeFor(state.user.role);
  if (location.hash !== `#/${home}`) location.hash = `#/${home}`;
  else void renderRoute();
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function utcFromLocal(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new ApiError("Choose a valid date and time.", 400, "invalid-argument");
  return date.toISOString();
}

function commitmentFromForm(values) {
  const responseDueAt = utcFromLocal(values.responseDueAt);
  const deliveryDueAt = utcFromLocal(values.deliveryDueAt);
  if (Date.parse(deliveryDueAt) <= Date.parse(responseDueAt)) throw new ApiError("Set the support deadline after the response deadline.", 400);
  if (Date.parse(responseDueAt) <= dateValue(state.clock)?.getTime()) throw new ApiError("Set the response deadline in the future.", 400);
  return {
    studentLabel: values.studentLabel.trim(),
    supportInstructions: values.supportInstructions.trim(),
    proposedOwnerId: values.proposedOwnerId,
    targetDepartmentId: values.targetDepartmentId,
    responseDueAt,
    deliveryDueAt,
  };
}

function validateFields(form) {
  for (const field of form.querySelectorAll("[data-field-error]")) field.remove();
  form.querySelector("[data-error-list]")?.remove();
  for (const control of form.querySelectorAll("[data-care-invalid]")) {
    control.removeAttribute("aria-invalid");
    control.removeAttribute("data-care-invalid");
    if (control.dataset.previousDescription) control.setAttribute("aria-describedby", control.dataset.previousDescription);
    else control.removeAttribute("aria-describedby");
    delete control.dataset.previousDescription;
  }
  const errors = [...form.elements].filter((control) => control.id && control.willValidate && (!control.validity.valid || (control.required && typeof control.value === "string" && !control.value.trim())));
  const response = form.elements.responseDueAt;
  const delivery = form.elements.deliveryDueAt;
  const reversedDates = response?.value && delivery?.value && delivery.value <= response.value;
  if (reversedDates && !errors.includes(delivery)) errors.push(delivery);
  if (!errors.length) return true;
  const summary = document.createElement("section");
  summary.className = "error-summary"; summary.dataset.errorList = ""; summary.tabIndex = -1;
  summary.setAttribute("aria-label", "Check the highlighted fields");
  summary.innerHTML = "<h3>Check the highlighted fields</h3><ul></ul>";
  for (const control of errors) {
    const label = control.labels?.[0]?.textContent.trim() || "This field";
    const message = reversedDates && control === delivery ? "Choose a support deadline after the response deadline." : control.value.trim() ? control.validationMessage : "Enter " + label.toLowerCase() + ".";
    const hint = document.createElement("p"); hint.className = "form-error"; hint.dataset.fieldError = ""; hint.id = control.id + "-error"; hint.textContent = message;
    control.insertAdjacentElement("afterend", hint);
    control.dataset.previousDescription = control.getAttribute("aria-describedby") || "";
    control.setAttribute("aria-describedby", [control.dataset.previousDescription, hint.id].filter(Boolean).join(" "));
    control.setAttribute("aria-invalid", "true"); control.dataset.careInvalid = "";
    const item = document.createElement("li");
    const link = document.createElement("a"); link.href = "#" + control.id; link.textContent = label + ": " + message;
    link.addEventListener("click", (event) => { event.preventDefault(); control.focus(); });
    item.append(link); summary.querySelector("ul").append(item);
  }
  form.prepend(summary); summary.focus(); return false;
}

function setFormError(form, message) {
  const target = form?.querySelector(".form-error");
  if (target) target.textContent = message;
  else showToast(message, true);
}

function setSubmitting(form, value, fallback = "Save") {
  const button = form.querySelector('[type="submit"]');
  if (!button) return;
  button.disabled = value;
  if (value) form.dataset.pending = "true";
  else delete form.dataset.pending;
  if (value) { button.dataset.label = button.innerHTML; button.textContent = "Saving…"; }
  else if (button.dataset.label) { button.innerHTML = button.dataset.label; delete button.dataset.label; }
  else button.textContent = fallback;
}

async function postCreate(path, body) {
  const key = path + "\n" + JSON.stringify(body);
  if (!pendingCreates.has(key)) pendingCreates.set(key, crypto.randomUUID());
  try {
    const result = await api(path, { method: "POST", body, headers: { "Idempotency-Key": pendingCreates.get(key) } });
    pendingCreates.delete(key);
    return result;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) pendingCreates.delete(key);
    throw error;
  }
}

async function handleSubmit(event) {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  if (form.dataset.pending || form.querySelector('[type="submit"]')?.disabled) return;
  if (form.hasAttribute("data-error-summary")) {
    if (!validateFields(form)) return;
  } else if (!form.reportValidity()) return;
  const kind = form.dataset.form;
  const values = formData(form);
  setFormError(form, "");
  if (kind === "login") {
    const button = form.querySelector('[type="submit"]');
    button.disabled = true; button.dataset.label = button.innerHTML; button.textContent = "Signing in…";
    try {
      await signIn(values.email, values.password);
      state.user = await api("/v1/me");
      state.clock = state.user.serverTime || new Date().toISOString();

      navigateAfterSignIn();
    } catch (error) {
      setFormError(form, safeMessage(error));
      button.disabled = false; button.innerHTML = button.dataset.label || "Sign in"; delete button.dataset.label;
    }
    return;
  }
  setSubmitting(form, true);
  try {
    if (["new-intake", "intake-message", "convert-intake", "resolve-intake"].includes(kind)) {
      await saveIntakeForm(kind, form, values);
    } else if (kind === "create-case") {
      const result = await postCreate("/v1/cases", {
        studentId: values.studentId,
        title: values.title.trim(),
        summary: values.summary.trim(),
        commitments: [commitmentFromForm(values)],
      });
      dialog.close();
      showToast("Support case created. The department request is ready to review.");
      go(`case/${encodeURIComponent(result.caseId)}`);
    } else if (kind === "add-commitment") {
      const result = await postCreate("/v1/cases/" + encodeURIComponent(form.dataset.caseId) + "/commitments", commitmentFromForm(values));
      dialog.close(); showToast("Department commitment added."); go(`case/${encodeURIComponent(result.caseId)}`);
    } else if (["student-label", "verify", "close-unconfirmed", "negotiation-decision"].includes(kind)) {
      const { id } = form.dataset;
      const body = kind === "close-unconfirmed" ? undefined : values;
      await api("/v1/commitments/" + encodeURIComponent(id) + "/" + kind, { method: "POST", body });
      if (!form.isConnected || !dialog.open) return;
      dialog.close();
      showToast(kind === "verify" && values.outcome !== "verified" ? "Your coordinator has been told you need follow-up." : "Update saved.");
      await renderRoute();
    } else if (kind === "reject") {
      await api(`/v1/commitments/${encodeURIComponent(form.dataset.id)}/reject`, { method: "POST", body: { reason: values.reason.trim() } });
      dialog.close(); showToast("Request declined. The coordinator remains responsible."); await renderRoute();
    } else if (kind === "negotiate") {
      await api(`/v1/commitments/${encodeURIComponent(form.dataset.id)}/negotiate`, { method: "POST", body: {
        note: values.note.trim(),
        ...(values.response ? { proposedResponseDueAt: utcFromLocal(values.response) } : {}),
        ...(values.delivery ? { proposedDeliveryDueAt: utcFromLocal(values.delivery) } : {}),
      } });
      dialog.close(); showToast("Your proposed change was sent to the coordinator."); await renderRoute();
    } else if (kind === "deliver") {
      await api(`/v1/commitments/${encodeURIComponent(form.dataset.id)}/deliver`, { method: "POST", body: { proof: values.proof.trim() } });
      dialog.close(); showToast("Delivery recorded. The student can now confirm it."); await renderRoute();
    } else if (kind === "reopen") {
      await api(`/v1/commitments/${encodeURIComponent(form.dataset.id)}/reopen`, { method: "POST", body: { note: values.note.trim() } });
      dialog.close(); showToast("Support reopened. The follow-up is back with you."); await renderRoute();
    } else if (kind === "decision") {
      await api("/v1/authorised-decisions", { method: "POST", body: { commitmentId: form.dataset.id, decision: "reassign", newOwnerId: values.newOwnerId, note: values.note.trim() } });
      dialog.close(); showToast("Decision recorded. The officer must accept before ownership changes."); await renderRoute();
    } else if (kind === "policy") {
      state.policy = await api("/v1/policy", { method: "PUT", body: {
        responseWindowHours: Number(values.responseWindowHours),
        verificationGraceDays: Number(values.verificationGraceDays),
        maxRecoveryAttempts: Number(values.maxRecoveryAttempts),
      } });
      showToast("Recovery policy updated and recorded."); await renderRoute();
    } else if (kind === "availability") {
      await api("/v1/me/availability", { method: "POST", body: { available: form.elements.available.checked } });
      state.user.available = form.elements.available.checked;
      showToast("Your backup availability was updated."); await renderRoute();
    } else if (kind === "clock") {
      const result = await api("/v1/demo/clock", { method: "POST", body: { time: utcFromLocal(values.time) } });
      state.clock = result.controlledNow;
      state.user.serverTime = result.controlledNow;
      state.cases = [];
      showToast("Local demo time updated."); await renderRoute();
    }
  } catch (error) {
    setFormError(form, safeMessage(error));
    setSubmitting(form, false);
  }
}

async function handleClick(event) {
  const filter = event.target.closest("[data-filter]");
  if (filter) {
    state.overviewPage = 1;
    state.overviewFilter = filter.dataset.filter;
    app.innerHTML = coordinatorOverview();
    app.querySelector(`.segment[data-filter="${state.overviewFilter}"]`)?.focus();
    return;
  }
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === "filter-requests") {
    state.officerFilter = button.dataset.filterValue;
    if (routePath()[1]) { history.replaceState(null, "", "#/requests"); }
    app.innerHTML = officerRequests();
    app.querySelector(`[data-filter-value="${state.officerFilter}"]`)?.focus();
    return;
  }
  if (action === "more-case-audits") {
    button.disabled = true;
    try {
      const query = new URLSearchParams({ limit: "30", ...(button.dataset.cursor ? { cursor: button.dataset.cursor } : {}) });
      const page = await api("/v1/cases/" + encodeURIComponent(id) + "/audits?" + query);
      const list = app.querySelector("#case-audits");
      if (!button.isConnected || !list) return;
      if (!button.dataset.cursor) list.replaceChildren();
      list.insertAdjacentHTML("beforeend", page.items.map(caseAuditHtml).join("") || "<p>No recent activity.</p>");
      button.dataset.cursor = page.nextCursor || "";
      if (!page.nextCursor) { focusMain(list); button.remove(); }
      else { button.textContent = "Load earlier activity"; button.disabled = false; }
    } catch (error) { button.disabled = false; showToast(safeMessage(error), true); }
    return;
  }
  if (action === "edit-label") {
    openWorkflowForm("Edit student-facing label", "This wording is visible to the student. Keep it non-sensitive.", "student-label", id, `<label for="workflow-note">Student-facing label</label><input class="form-control" id="workflow-note" name="studentLabel" maxlength="120" value="${esc(button.dataset.label)}" required />`, "Save label");
    return;
  }
  if (action === "recovery-filter") { state.recoveryFilter = button.dataset.filterValue; go("recovery"); return; }
  if (action === "intake-queue") { state.intakeQueue = button.dataset.queue; go("intake"); return; }
  if (action === "review-delivered") { focusMain(document.getElementById("support-" + id)); return; }
  if (action === "contact-coordinator") {
    button.disabled = true;
    try {
      const result = await api("/v1/intake/conversation/" + encodeURIComponent(button.dataset.caseId));
      if (!button.isConnected) return;
      if (result.id) go("intake/" + encodeURIComponent(result.id) + "/reply");
      else newIntakeDialog(button.dataset.caseId);
    } catch (error) { if (button.isConnected) showToast(safeMessage(error), true); }
    finally { if (button.isConnected) button.disabled = false; }
    return;
  }
  if (action === "new-intake") { newIntakeDialog(); return; }
  if (action === "convert-intake") { convertIntakeDialog(id, button.dataset.title); return; }
  if (action === "resolve-intake") {
    openWorkflowForm("Mark request answered", "The student can still read your private reply. This does not open or close a support case.", action, id, "", "Mark answered");
    return;
  }
  if (action === "review-intake") {
    button.disabled = true;
    try { await api("/v1/intake/" + encodeURIComponent(id) + "/review", { method: "POST" }); if (button.isConnected) await renderRoute(); }
    catch (error) { if (button.isConnected) { button.disabled = false; showToast(safeMessage(error), true); } }
    return;
  }
  if (action === "show-more-overview") {
    const firstNew = app.querySelectorAll(".data-table tbody tr").length;
    state.overviewPage += 1;
    app.innerHTML = coordinatorOverview();
    app.querySelectorAll(".data-table tbody tr")[firstNew]?.querySelector("a")?.focus();
    return;
  }
  if (action === "toggle-menu") {
    state.menuOpen = !state.menuOpen;
    document.querySelector("#mobile-nav")?.classList.toggle("open", state.menuOpen);
    button.setAttribute("aria-expanded", String(state.menuOpen));
    button.setAttribute("aria-label", state.menuOpen ? "Close menu" : "Open menu");
    return;
  }
  if (action === "toggle-password") {
    const input = document.querySelector("#login-password");
    if (input) { const show = input.type === "password"; input.type = show ? "text" : "password"; button.textContent = show ? "Hide" : "Show"; }
    return;
  }
  if (action === "use-demo") {
    const email = button.dataset.email;
    const emailInput = document.querySelector("#login-email");
    const passwordInput = document.querySelector("#login-password");
    if (emailInput && passwordInput) { emailInput.value = email; passwordInput.value = demoPassword; passwordInput.focus(); }
    return;
  }
  if (action === "sign-out") { signOut(); clearWorkspaceState(); location.hash = "#/login"; showLogin(); return; }
  if (action === "new-case") { newCaseDialog(); return; }
  if (action === "add-commitment") { addCommitmentDialog(button.dataset.caseId || routePath()[1]); return; }
  if (action === "open-reject") { actionDialog("reject", id); return; }
  if (action === "open-negotiate") { actionDialog("negotiate", id); return; }
  if (action === "open-deliver") { actionDialog("deliver", id); return; }
  if (action === "open-reopen") { actionDialog("reopen", id); return; }
  if (action === "authorised-reassign") {
    actionDialog("decision", id);
    const decisionForm = dialog.querySelector("form");
    const submit = decisionForm.querySelector('[type="submit"]');
    submit.disabled = true;
    try {
      const officers = await directory("officer", button.dataset.department);
      if (!dialog.open || !decisionForm.isConnected) return;
      const select = decisionForm.querySelector('[name="newOwnerId"]');
      const eligible = officers.filter((officer) => officer.available !== false);
      if (select) select.innerHTML = `<option value="">Choose an officer…</option>${eligible.map((officer) => `<option value="${esc(officer.id)}">${esc(officer.displayName)}</option>`).join("")}`;
      submit.disabled = !eligible.length;
      if (!eligible.length) setFormError(decisionForm, "No available officers were found. Keep this in review and contact the department to arrange coverage. The current owner remains responsible.");
    } catch (error) { if (dialog.open && decisionForm.isConnected) setFormError(decisionForm, safeMessage(error)); }
    return;
  }
  if (action === "accept") {
    button.disabled = true;
    try { await api(`/v1/commitments/${encodeURIComponent(id)}/accept`, { method: "POST" }); showToast("You accepted the request. It is now assigned to you."); await renderRoute(); }
    catch (error) { button.disabled = false; showToast(safeMessage(error), true); }
    return;
  }
  if (action === "verify") {
    const outcome = button.dataset.outcome;
    const help = button.dataset.help === "true";
    const title = help ? "Ask for more help" : outcome === "partial" ? "Confirm partial support" : "Confirm you received support";
    const detail = outcome === "verified" ? "Your coordinator will see that you confirmed this support." : "Your coordinator will review what you still need and arrange follow-up.";
    openWorkflowForm(title, detail, "verify", id, `<input type="hidden" name="outcome" value="${help ? "not_received" : esc(outcome)}" />`, "Send response");
    return;
  }
  if (action === "close-unconfirmed") {
    openWorkflowForm("Close without confirmation", "The delivery record will remain, and the support will still show as unconfirmed.", action, id, "", "Close unconfirmed");
    return;
  }
  if (action === "negotiation-decision") {
    const decision = button.dataset.decision;
    openWorkflowForm(decision === "approve" ? "Approve the proposed dates" : "Decline the proposal", decision === "approve" ? "The officer will be asked to accept the revised request." : "The officer will receive your reason and may be given extra time to respond.", action, id, `<input type="hidden" name="decision" value="${esc(decision)}" /><label for="workflow-note">Reason</label><textarea class="form-control" id="workflow-note" name="note" maxlength="1000" required></textarea>`, "Record decision");
    return;
  }
  if (action === "run-recovery") {
    const version = routeRenderVersion;
    button.disabled = true; button.textContent = "Checking…";
    try { const result = await api("/v1/recovery/run", { method: "POST" }); if (version !== routeRenderVersion) return; const handled = result.results?.length || 0; showToast(handled ? `Recovery updated ${handled} commitment${handled === 1 ? "" : "s"}.` : "No recovery actions are due right now."); state.cases = []; await renderRoute(); }
    catch (error) { button.disabled = false; showToast(safeMessage(error), true); }
    return;
  }
  if (action === "mark-read") {
    button.disabled = true;
    try { await api(`/v1/notifications/${encodeURIComponent(id)}/read`, { method: "POST" }); if (!button.isConnected) return; state.notifications = state.notifications.map((item) => item.id === id ? { ...item, readAt: new Date().toISOString() } : item); state.unread = Math.max(0, state.unread - 1); app.innerHTML = notificationsPage(); focusMain(); void refreshUnread(); }
    catch (error) { button.disabled = false; showToast(safeMessage(error), true); }
    return;
  }
  if (action === "select-request") {
    history.pushState(null, "", "#/requests/" + encodeURIComponent(id));
    app.innerHTML = officerRequests();
    focusMain(app.querySelector(".request-detail"));
    return;
  }
  if (action === "back-to-cases") { go(state.user.role === "officer" ? "requests" : "overview"); return; }
  if (action === "retry-route") { go(button.dataset.route); return; }
  if (action === "load-more") { await loadMoreCases(button); return; }
  if (action === "load-notifications") { await loadMoreNotifications(button); return; }
  if (action === "view-system-audit") { await loadSystemAudits(button); return; }
}

async function loadMoreCases(button) {
  if (!state.nextCaseCursor) return;
  const requestedBy = state.user?.id;
  const routeHash = location.hash;
  const cursor = state.nextCaseCursor;
  button.disabled = true; button.textContent = "Loading…";
  try {
    const version = routeRenderVersion;
    const page = await casePage(cursor);
    if (state.user?.id !== requestedBy || location.hash !== routeHash || version !== routeRenderVersion) return;
    state.cases.push(...page.cases);
    state.missingCases += page.missing;
    state.nextCaseCursor = page.cursor;
    const name = currentRouteName();
    app.innerHTML = name === "requests" ? officerRequests() : name === "recovery" ? recoveryPage() : name === "support" ? renderShell(studentSupport(), "support") : coordinatorOverview();
    focusMain();
  } catch (error) { button.disabled = false; button.textContent = "Load more"; showToast(safeMessage(error), true); }
}

async function loadMoreNotifications(button) {
  if (!state.nextNotificationCursor) return;
  const requestedBy = state.user?.id;
  const routeHash = location.hash;
  const cursor = state.nextNotificationCursor;
  button.disabled = true; button.textContent = "Loading…";
  try {
    const result = await api(`/v1/notifications?limit=50&cursor=${encodeURIComponent(cursor)}`);
    if (state.user?.id !== requestedBy || location.hash !== routeHash || !button.isConnected) return;
    state.notifications.push(...(result.notifications || [])); state.nextNotificationCursor = result.nextCursor;
    app.innerHTML = notificationsPage();
  } catch (error) { button.disabled = false; showToast(safeMessage(error), true); }
}

async function loadSystemAudits(button) {
  button.disabled = true;
  const container = document.querySelector("#system-audits");
  const routeHash = location.hash;
  try {
    const query = new URLSearchParams({ limit: "20", ...(button.dataset.cursor ? { cursor: button.dataset.cursor } : {}) });
    const result = await api("/v1/system-audits?" + query);
    if (container?.isConnected && routeHash === location.hash) {
      const rows = result.items.map(caseAuditHtml).join("");
      if (!button.dataset.cursor) container.replaceChildren();
      container.insertAdjacentHTML("beforeend", rows || "<p>No administrative activity yet.</p>");
      button.dataset.cursor = result.nextCursor || "";
      if (result.nextCursor) button.textContent = "Load earlier activity";
      else { focusMain(container); button.remove(); }
    }
  } catch (error) { if (container?.isConnected && routeHash === location.hash) container.innerHTML = `<p class="form-error">${esc(safeMessage(error))}</p>`; }
  finally { if (button.isConnected) button.disabled = false; }
}

async function handleDialogClick(event) {
  if (event.target.closest("[data-dialog-close]") && !dialog.querySelector("form[data-pending]")) dialog.close();
  if (event.target.closest("[data-directory-retry]")) await hydrateCommitmentSelects(dialog.querySelector("form"));
}

async function handleInput(event) {
  if (event.target.matches('[data-search="cases"]')) {
    state.overviewPage = 1;
    state.overviewSearch = event.target.value;
    const result = coordinatorOverview();
    const doc = new DOMParser().parseFromString(result, "text/html");
    const replacement = doc.querySelector(".data-table-wrap");
    const currentWrap = document.querySelector(".data-table-wrap");
    if (replacement && currentWrap) currentWrap.replaceWith(replacement);
    const pages = app.querySelector(".overview-pagination");
    const newPages = doc.querySelector(".overview-pagination");
    if (pages && newPages) pages.replaceWith(newPages);
    const live = document.querySelector(".table-toolbar [aria-live]");
    const nextLive = doc.querySelector(".table-toolbar [aria-live]");
    if (live && nextLive) live.textContent = nextLive.textContent;
  }
}

app.addEventListener("click", (event) => { void handleClick(event); });
app.addEventListener("submit", (event) => { void handleSubmit(event); });
app.addEventListener("input", (event) => { void handleInput(event); });
dialog.addEventListener("click", (event) => { void handleDialogClick(event); });
dialog.addEventListener("cancel", (event) => { if (dialog.querySelector("form[data-pending]")) event.preventDefault(); });
dialog.addEventListener("input", (event) => { if (event.target.type === "datetime-local" && event.target.form) event.target.form.dataset.editedDates = "true"; });
dialog.addEventListener("submit", (event) => { void handleSubmit(event); });
document.querySelector(".skip-link").addEventListener("click", (event) => { event.preventDefault(); focusMain(); });
window.setInterval(refreshUnread, 30_000);
window.setInterval(refreshWorkspaceTime, 30_000);
window.addEventListener("focus", refreshUnread);
window.addEventListener("hashchange", () => { void renderRoute(); });
window.addEventListener("carerelay:session-expired", () => {
  clearWorkspaceState();
  location.hash = "#/login";
  showLogin();
});

if (location.hash === "#/login") {
  signOut(); showLogin();
} else if (!location.hash) {
  location.hash = hasSession() && state.user ? `#/${homeFor(state.user.role)}` : "#/home";
  void renderRoute();
} else {
  void renderRoute();
}
