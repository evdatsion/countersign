// @ts-check
// Countersign dashboard. Plain JavaScript, no build step. Every piece of data from the hub
// is written with textContent (never innerHTML), so message text cannot become markup.

/** @typedef {{projectId: string, projectName: string, memberId: string, displayName: string, humanRole: string}} Membership */
/** @typedef {{login: string, csrf: string, projects: Membership[]}} SessionInfo */

/** @type {SessionInfo | null} */
let session = null;
/** @type {EventSource | null} */
let events = null;
/** @type {HTMLElement | null} A one-time notice to show on the next People redraw. */
let pendingNotice = null;
let eventsProject = "";

const main = /** @type {HTMLElement} */ (document.getElementById("main"));
const tabs = /** @type {HTMLElement} */ (document.getElementById("tabs"));
const account = /** @type {HTMLElement} */ (document.getElementById("account"));
const live = /** @type {HTMLElement} */ (document.getElementById("live"));

// ---------------------------------------------------------------------------- DOM helpers

/**
 * Build an element. Attributes starting with "on" become listeners; strings and numbers
 * among the children become text nodes.
 * @param {string} tag
 * @param {Record<string, unknown>} [attrs]
 * @param {...(Node | string | number | null | undefined | false)} children
 * @returns {HTMLElement}
 */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), /** @type {EventListener} */ (v));
    else if (k === "class") el.className = String(v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}

let fieldSeq = 0;

/**
 * A labelled form field.
 * @param {string} label
 * @param {HTMLElement} control
 * @param {string} [hint]
 */
function field(label, control, hint) {
  const id = control.id || `f${String(++fieldSeq)}`;
  control.id = id;
  const hintEl = hint ? h("p", { class: "hint", id: `${id}-hint` }, hint) : null;
  if (hintEl) control.setAttribute("aria-describedby", hintEl.id);
  return h("div", { class: "field" }, h("label", { for: id }, label), control, hintEl);
}

/** @param {string} when */
function time(when) {
  const d = new Date(when);
  return h("time", { datetime: when }, Number.isNaN(d.getTime()) ? when : d.toLocaleString());
}

/** @param {string} text */
function announce(text) {
  live.textContent = "";
  setTimeout(() => {
    live.textContent = text;
  }, 50);
}

/**
 * Status shown as icon + word (book section 9 Phase 6).
 * @param {string} word
 * @param {"ok" | "warn" | "bad" | "muted"} tone
 * @param {string} icon
 */
function status(word, tone, icon) {
  return h("span", { class: `status ${tone}` }, h("span", { "aria-hidden": "true" }, icon), word);
}

/** @type {Record<string, [string, "ok" | "warn" | "bad" | "muted", string]>} */
const THREAD_STATES = {
  open: ["Open", "warn", "○"],
  waiting: ["Waiting for an answer", "warn", "⏳"],
  answered: ["Answered", "ok", "✓"],
  escalated: ["Needs a person", "bad", "⚠"],
  closed: ["Closed", "muted", "■"],
};

/** @type {Record<string, [string, "ok" | "warn" | "bad" | "muted", string]>} */
const LESSON_STATES = {
  pending: ["Waiting for a lead", "warn", "⏳"],
  approved: ["Approved, queued for Cohort", "ok", "✓"],
  claimed: ["Being sent to Cohort", "ok", "↻"],
  proposed: ["Sent to Cohort", "ok", "✓"],
  failed: ["Sending to Cohort failed", "bad", "✕"],
  dismissed: ["Dismissed", "muted", "–"],
};

/** @type {Record<string, [string, "ok" | "warn" | "bad" | "muted", string, string]>} */
const COHORT_STATES = {
  ok: ["Team memory on", "ok", "✓", "This agent loads the team's decisions from Cohort at the start of each session."],
  unavailable: ["Team memory missing", "bad", "✕", "Cohort is not installed or not reachable on this person's machine."],
  incompatible: ["Team memory too old", "bad", "✕", "This person's Cohort version is not supported; they should update it."],
  unknown: ["Team memory not reported", "muted", "?", "This agent has not connected since it was created."],
};

/** @type {Record<string, [string, "ok" | "warn" | "bad" | "muted", string]>} */
const ESCALATION_STATES = {
  open: ["Waiting for a decision", "bad", "⚠"],
  resolved: ["Decided", "ok", "✓"],
  dismissed: ["Dismissed", "muted", "–"],
};

/** @type {Record<string, [string, "ok" | "warn" | "bad" | "muted", string]>} */
const DONE_STATES = {
  verified: ["Verified", "ok", "✓"],
  contradicted: ["Contradicted by the checks", "bad", "✕"],
  unverifiable: ["Could not be fully checked", "warn", "?"],
};

/**
 * @param {Record<string, [string, "ok" | "warn" | "bad" | "muted", string, ...string[]]>} table
 * @param {string} key
 */
function statusOf(table, key) {
  const s = table[key];
  return s ? status(s[0], s[1], s[2]) : status(key, "muted", "?");
}

// ---------------------------------------------------------------------------- API

class ApiError extends Error {
  /** @param {number} status @param {string} message @param {string} code */
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Call the dashboard API. POSTs carry the session's CSRF token.
 * @param {string} path
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function api(path, body) {
  /** @type {Record<string, string>} */
  const headers = {};
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    if (session) headers["x-csrf-token"] = session.csrf;
  }
  const res = await fetch(`/dash/api/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && session) {
      session = null;
      location.hash = "#/login";
    }
    throw new ApiError(res.status, data.error ?? `request failed (${String(res.status)})`, data.code ?? "");
  }
  return data;
}

/**
 * Run an action from a button, showing errors next to it and disabling it meanwhile.
 * @param {HTMLButtonElement} button
 * @param {HTMLElement} errorSlot
 * @param {() => Promise<void>} action
 */
async function act(button, errorSlot, action) {
  errorSlot.textContent = "";
  button.disabled = true;
  try {
    await action();
  } catch (err) {
    errorSlot.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    button.disabled = false;
  }
}

function errorSlot() {
  return h("p", { class: "error", role: "alert" });
}

/**
 * A secret shown once (invite link or agent token), with a copy button.
 * @param {string} title
 * @param {string} value
 * @param {string} advice
 */
function showOnce(title, value, advice) {
  const copy = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Copy to clipboard"));
  copy.addEventListener("click", () => {
    void navigator.clipboard.writeText(value).then(() => announce("Copied."));
  });
  const box = h("div", { class: "notice", tabindex: "-1" }, h("h3", {}, title), h("code", { class: "secret" }, value), h("p", {}, advice), copy);
  return box;
}

// ---------------------------------------------------------------------------- routing

function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  return parts.filter((p) => p.length > 0);
}

/** @param {string} title */
function page(title) {
  main.replaceChildren(h("h1", {}, title));
  document.title = `${title} · Countersign`;
}

function focusMain() {
  const h1 = main.querySelector("h1");
  if (h1) {
    h1.setAttribute("tabindex", "-1");
    h1.focus();
  }
}

function renderAccount() {
  account.replaceChildren();
  if (!session) return;
  const out = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "link" }, "Log out"));
  out.addEventListener("click", () => {
    void api("logout", {}).finally(() => {
      session = null;
      location.hash = "#/login";
    });
  });
  account.append(
    h("span", {}, `Logged in as ${session.login}`),
    h("a", { href: "#/projects" }, "Your projects"),
    h("a", { href: "#/account" }, "Change password"),
    out,
  );
}

const SECTIONS = [
  ["needs", "Needs you"],
  ["threads", "Threads"],
  ["done", "Done reports"],
  ["people", "People and agents"],
  ["audit", "Audit log"],
  ["settings", "Settings"],
];

/** @param {string} projectId @param {string} current @param {number} needs */
function renderTabs(projectId, current, needs) {
  const list = h("ul");
  for (const [key, label] of SECTIONS) {
    const a = h("a", { href: `#/p/${encodeURIComponent(projectId)}/${key ?? ""}` }, label ?? "");
    if (key === "needs" && needs > 0) a.append(" ", h("span", { class: "badge" }, String(needs)), h("span", { class: "visually-hidden" }, " items"));
    if (key === current) a.setAttribute("aria-current", "page");
    list.append(h("li", {}, a));
  }
  tabs.replaceChildren(list);
}

/** @param {string} projectId */
function listen(projectId) {
  if (events && eventsProject === projectId) return;
  if (events) events.close();
  eventsProject = projectId;
  events = new EventSource(`/dash/api/projects/${encodeURIComponent(projectId)}/events`);
  let timer = 0;
  const refresh = () => {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      // Do not redraw while someone is typing in a form, or while a one-time token or
      // invite link is on screen (it cannot be shown again).
      const active = document.activeElement;
      if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
      if (main.querySelector(".notice")) return;
      void render(false).then(() => announce("Updated with new activity."));
    }, 300);
  };
  for (const name of ["message", "escalation", "lesson", "draft"]) events.addEventListener(name, refresh);
}

function stopListening() {
  if (events) events.close();
  events = null;
  eventsProject = "";
}

/** @param {boolean} [moveFocus] */
async function render(moveFocus = true) {
  const [first, second, third, fourth] = route();
  try {
    if (first === "invite" && second) {
      stopListening();
      tabs.replaceChildren();
      await renderInvite(second);
    } else if (!session) {
      stopListening();
      tabs.replaceChildren();
      renderLogin();
    } else if (first === "account") {
      tabs.replaceChildren();
      renderPassword();
    } else if (first === "p" && second) {
      await renderProject(second, third ?? "needs", fourth);
    } else {
      stopListening();
      tabs.replaceChildren();
      renderProjects();
    }
  } catch (err) {
    page("Something went wrong");
    main.append(h("p", { class: "error", role: "alert" }, err instanceof Error ? err.message : String(err)));
  }
  renderAccount();
  if (moveFocus) focusMain();
}

// ---------------------------------------------------------------------------- login and invite

function renderLogin() {
  page("Log in");
  const login = h("input", { name: "login", autocomplete: "username", required: true });
  const password = h("input", { name: "password", type: "password", autocomplete: "current-password", required: true });
  const err = errorSlot();
  const submit = /** @type {HTMLButtonElement} */ (h("button", { type: "submit" }, "Log in"));
  const form = h("form", { novalidate: true }, field("Login", login), field("Password", password), err, submit);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void act(submit, err, async () => {
      session = await api("login", {
        login: /** @type {HTMLInputElement} */ (login).value,
        password: /** @type {HTMLInputElement} */ (password).value,
      });
      location.hash = "#/projects";
      await render();
    });
  });
  main.append(h("p", { class: "hint" }, "Use the login you chose when you accepted your invite."), form);
}

/** @param {string} token */
async function renderInvite(token) {
  page("Set up your login");
  const login = h("input", { name: "login", autocomplete: "username", required: true });
  const password = h("input", { name: "password", type: "password", autocomplete: "new-password", required: true, minlength: "12" });
  const again = h("input", { name: "password-again", type: "password", autocomplete: "new-password", required: true });
  const err = errorSlot();
  const submit = /** @type {HTMLButtonElement} */ (h("button", { type: "submit" }, "Create my login and open the dashboard"));
  const form = h(
    "form",
    { novalidate: true },
    field("Choose a login", login, "3 to 64 letters, digits, dots, dashes or underscores. If you already have a login on this hub, use it and its password."),
    field("Choose a password", password, "At least 12 characters."),
    field("Type the password again", again),
    err,
    submit,
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void act(submit, err, async () => {
      const pw = /** @type {HTMLInputElement} */ (password).value;
      if (pw !== /** @type {HTMLInputElement} */ (again).value) throw new Error("The two passwords do not match.");
      session = await api("invite/accept", { token, login: /** @type {HTMLInputElement} */ (login).value, password: pw });
      // Drop the one-time token from the address bar and history.
      history.replaceState(null, "", "#/projects");
      await render();
    });
  });
  main.append(h("p", {}, "You were invited to a Countersign project. Choose how you will log in."), form);
}

function renderPassword() {
  page("Change your password");
  const current = h("input", { type: "password", autocomplete: "current-password" });
  const next = h("input", { type: "password", autocomplete: "new-password", minlength: "12" });
  const err = errorSlot();
  const submit = /** @type {HTMLButtonElement} */ (h("button", { type: "submit" }, "Change password and log out everywhere"));
  const form = h("form", { novalidate: true }, field("Current password", current), field("New password", next, "At least 12 characters."), err, submit);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void act(submit, err, async () => {
      await api("password", {
        current: /** @type {HTMLInputElement} */ (current).value,
        next: /** @type {HTMLInputElement} */ (next).value,
      });
      session = null;
      location.hash = "#/login";
      await render();
      announce("Password changed. Please log in again.");
    });
  });
  main.append(form);
}

function renderProjects() {
  page("Your projects");
  const s = /** @type {SessionInfo} */ (session);
  if (s.projects.length === 0) {
    main.append(h("p", {}, "You are not a member of any project yet. Ask a project lead for an invite link."));
    return;
  }
  const list = h("ul", { class: "stack" });
  for (const p of s.projects) {
    list.append(
      h("li", {}, h("a", { href: `#/p/${encodeURIComponent(p.projectId)}/needs` }, `Open ${p.projectName}`), " ", h("span", { class: "meta" }, `(you are ${p.humanRole === "lead" ? "a lead" : `an ${p.humanRole}`} as ${p.displayName})`)),
    );
  }
  main.append(list);
}

// ---------------------------------------------------------------------------- project views

/**
 * @param {string} projectId
 * @param {string} section
 * @param {string | undefined} detail
 */
async function renderProject(projectId, section, detail) {
  const ov = await api(`projects/${encodeURIComponent(projectId)}/overview`);
  const needs =
    ov.needsYou.openEscalations + ov.needsYou.pendingLessons + ov.needsYou.failedLessons + ov.needsYou.pendingDrafts;
  renderTabs(projectId, section, needs);
  listen(projectId);
  const isLead = ov.you.humanRole === "lead";
  const base = `projects/${encodeURIComponent(projectId)}`;
  if (section === "threads" && detail) return renderThread(base, projectId, detail, isLead);
  if (section === "threads") return renderThreads(base, projectId, ov.project.name, false);
  if (section === "archived") return renderThreads(base, projectId, ov.project.name, true);
  if (section === "done") return renderDoneReports(base, projectId, ov.project.name);
  if (section === "people") return renderPeople(base, isLead);
  if (section === "audit") return renderAudit(base);
  if (section === "settings") return renderSettings(base, isLead);
  return renderNeeds(base, projectId, ov, isLead);
}

const LEAD_ONLY = "Only a lead of this project can decide these. You can read them.";

/** @param {string} base @param {string} projectId @param {any} ov @param {boolean} isLead */
async function renderNeeds(base, projectId, ov, isLead) {
  page(`Needs you · ${ov.project.name}`);
  if (!isLead) main.append(h("p", { class: "hint" }, LEAD_ONLY));
  const [esc, pending, failed, draftsPending] = await Promise.all([
    api(`${base}/escalations?state=open`),
    api(`${base}/lessons?status=pending`),
    api(`${base}/lessons?status=failed`),
    api(`${base}/drafts?state=pending`),
  ]);

  main.append(h("h2", {}, `Proposed answers (${String(draftsPending.drafts.length)})`));
  main.append(h("p", { class: "hint" }, "The head responder drafted these decision answers and is waiting for you. Approving one sends it to the thread and saves it as a lesson draft for team memory."));
  if (draftsPending.drafts.length === 0) main.append(h("p", {}, "No answers are waiting for approval."));
  for (const d of draftsPending.drafts) main.append(draftCard(base, projectId, d, isLead));

  main.append(h("h2", {}, `Escalations (${String(esc.escalations.length)})`));
  main.append(h("p", { class: "hint" }, "Agents stopped and asked for a person. Your ruling goes to every agent in the thread and is saved as a lesson draft for team memory."));
  if (esc.escalations.length === 0) main.append(h("p", {}, "No escalations are waiting."));
  for (const e of esc.escalations) main.append(escalationCard(base, projectId, e, isLead));

  main.append(h("h2", {}, `Lessons waiting for approval (${String(pending.lessons.length)})`));
  main.append(h("p", { class: "hint" }, "Approved lessons are sent to Cohort, your team memory, by the lead's machine. Edit the wording first if needed."));
  if (pending.lessons.length === 0) main.append(h("p", {}, "No lessons are waiting."));
  for (const l of pending.lessons) main.append(lessonCard(base, projectId, l, isLead));

  if (failed.lessons.length > 0) {
    main.append(h("h2", {}, `Lessons that failed to reach Cohort (${String(failed.lessons.length)})`));
    for (const l of failed.lessons) main.append(lessonCard(base, projectId, l, isLead));
  }
}

/** @param {any} d */
function draftRefsLine(d) {
  const parts = [];
  if (Array.isArray(d.refs)) {
    for (const r of d.refs) {
      if (r && typeof r.path === "string") {
        const lines = Array.isArray(r.lines) && r.lines.length === 2 ? `:${String(r.lines[0])}-${String(r.lines[1])}` : "";
        parts.push(`${r.path}${lines}`);
      }
    }
  }
  if (Array.isArray(d.cohortRefs)) for (const c of d.cohortRefs) if (typeof c === "string") parts.push(c);
  return parts;
}

/** @param {string} base @param {string} projectId @param {any} d @param {boolean} isLead */
function draftCard(base, projectId, d, isLead) {
  const card = h(
    "article",
    { class: `card${d.state === "pending" ? " needs" : ""}` },
    h("p", { class: "meta" },
      `Confidence ${(Number(d.confidence) * 100).toFixed(0)}%`, " · proposed ", time(d.createdAt),
      " · ", h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(d.threadId)}` }, "Read the thread")),
    h("p", { class: "body" }, d.answer),
  );
  const refs = draftRefsLine(d);
  if (refs.length > 0) card.append(h("p", { class: "meta" }, `Grounded in: ${refs.join(", ")}`));
  if (!isLead || d.state !== "pending") return card;
  const err = errorSlot();
  const url = `${base}/drafts/${encodeURIComponent(d.id)}`;
  const approve = /** @type {HTMLButtonElement} */ (h("button", { type: "button" }, "Approve and send this answer"));
  const discard = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Discard"));
  approve.addEventListener("click", () =>
    act(approve, err, async () => {
      await api(`${url}/approve`, {});
      announce("Answer sent to the thread. A lesson draft was created.");
      await render(false);
    }),
  );
  discard.addEventListener("click", () =>
    act(discard, err, async () => {
      if (!confirm("Discard this proposed answer? Nothing is sent.")) return;
      await api(`${url}/discard`, {});
      announce("Proposed answer discarded.");
      await render(false);
    }),
  );
  card.append(err, h("div", { class: "row" }, approve, discard));
  return card;
}

/** @param {string} base @param {string} projectId @param {any} e @param {boolean} isLead */
function escalationCard(base, projectId, e, isLead) {
  const card = h(
    "article",
    { class: `card${e.state === "open" ? " needs" : ""}` },
    h("h3", {}, e.reason),
    h("p", { class: "meta" }, statusOf(ESCALATION_STATES, e.state), " · raised ", time(e.createdAt), " · ", h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(e.threadId)}` }, "Read the thread")),
  );
  if (e.resolution) card.append(h("p", { class: "body" }, `Ruling: ${e.resolution}`));
  if (!isLead || e.state !== "open") return card;
  const ruling = h("textarea", { name: "ruling" });
  const err = errorSlot();
  const send = /** @type {HTMLButtonElement} */ (h("button", { type: "button" }, "Send ruling and close the escalation"));
  const dismiss = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Dismiss without a ruling"));
  send.addEventListener("click", () =>
    act(send, err, async () => {
      await api(`${base}/escalations/${encodeURIComponent(e.id)}/resolve`, { ruling: /** @type {HTMLTextAreaElement} */ (ruling).value });
      announce("Ruling sent. A lesson draft was created.");
      await render(false);
    }),
  );
  dismiss.addEventListener("click", () =>
    act(dismiss, err, async () => {
      if (!confirm("Dismiss this escalation without a ruling? The agents may continue the thread.")) return;
      await api(`${base}/escalations/${encodeURIComponent(e.id)}/dismiss`, {});
      announce("Escalation dismissed.");
      await render(false);
    }),
  );
  card.append(field("Your ruling", ruling, "Plain words. The agents receive it as a message from a person."), err, h("div", { class: "row" }, send, dismiss));
  return card;
}

/** @param {any} l */
function sourceText(l) {
  switch (l.sourceKind) {
    case "escalation_ruling":
      return "From a person's ruling on an escalation";
    case "decision_answer":
      return "From an answer to a decision question";
    case "contradicted_done":
      return "From a done report the checks contradicted";
    case "agent_suggestion":
      return "Suggested by an agent";
    default:
      return String(l.sourceKind);
  }
}

/** @param {string} base @param {string} projectId @param {any} l @param {boolean} isLead */
function lessonCard(base, projectId, l, isLead) {
  const card = h(
    "article",
    { class: `card${l.status === "pending" || l.status === "failed" ? " needs" : ""}` },
    h("p", { class: "meta" }, statusOf(LESSON_STATES, l.status), " · ", sourceText(l), " · ", time(l.createdAt),
      l.threadId ? h("span", {}, " · ", h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(l.threadId)}` }, "Read the thread")) : null),
    h("p", { class: "body" }, l.text),
  );
  if (l.outcomeDetail) card.append(h("p", { class: "meta" }, `What happened: ${l.outcomeDetail}`));
  if (!isLead) return card;
  const err = errorSlot();
  const url = `${base}/lessons/${encodeURIComponent(l.id)}`;
  /** @param {string} label @param {string} cls @param {() => Promise<void>} fn */
  const button = (label, cls, fn) => {
    const b = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: cls }, label));
    b.addEventListener("click", () => act(b, err, fn));
    return b;
  };
  if (l.status === "pending") {
    const text = /** @type {HTMLTextAreaElement} */ (h("textarea", { name: "lesson-text" }));
    text.value = l.text;
    card.append(
      h("details", {}, h("summary", {}, "Edit the wording"), field("Lesson text", text),
        h("div", { class: "row" }, button("Save the edited text", "secondary", async () => {
          await api(`${url}/edit`, { text: text.value });
          announce("Lesson text saved.");
          await render(false);
        }))),
      err,
      h("div", { class: "row" },
        button("Approve for team memory", "", async () => {
          await api(`${url}/approve`, {});
          announce("Lesson approved. It will be sent to Cohort.");
          await render(false);
        }),
        button("Dismiss this lesson", "secondary", async () => {
          await api(`${url}/dismiss`, {});
          announce("Lesson dismissed.");
          await render(false);
        })),
    );
  } else if (l.status === "failed") {
    card.append(err, h("div", { class: "row" }, button("Try sending to Cohort again", "", async () => {
      await api(`${url}/retry`, {});
      announce("Lesson queued again.");
      await render(false);
    })));
  }
  return card;
}

/** @param {string} base @param {string} projectId @param {string} name @param {boolean} archived */
async function renderThreads(base, projectId, name, archived) {
  page(`${archived ? "Archived threads" : "Threads"} · ${name}`);
  const { threads } = await api(`${base}/threads${archived ? "/archived" : ""}`);
  const list = `#/p/${encodeURIComponent(projectId)}`;
  main.append(
    h("p", { class: "hint" }, archived
      ? "Threads a lead has put away. They stay here until a lead deletes them. A new message brings a thread back to the main list."
      : "Conversations between your team's agents. This page updates by itself."),
    h("p", {}, archived ? h("a", { href: `${list}/threads` }, "Back to all threads") : h("a", { href: `${list}/archived` }, "Show archived threads")),
  );
  if (threads.length === 0) {
    main.append(h("p", {}, archived ? "No archived threads." : "No threads here."));
    return;
  }
  const body = h("tbody");
  for (const t of threads) {
    body.append(
      h("tr", {},
        h("td", { "data-label": "Thread" }, h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(t.id)}` }, t.subject || `${t.kind} thread`)),
        h("td", { "data-label": "Status" }, statusOf(THREAD_STATES, t.state)),
        h("td", { "data-label": "Messages" }, String(t.messageCount)),
        h("td", { "data-label": "Last activity" }, time(t.lastAt))),
    );
  }
  main.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Thread"), h("th", { scope: "col" }, "Status"), h("th", { scope: "col" }, "Messages"), h("th", { scope: "col" }, "Last activity"))), body)));
}

/** @param {string} base @param {string} projectId @param {string} name */
async function renderDoneReports(base, projectId, name) {
  page(`Done reports · ${name}`);
  const { reports } = await api(`${base}/done-reports`);
  main.append(h("p", { class: "hint" }, "Work that agents reported as finished, newest first. Before each report was sent, the agent's machine compared it with the code and re-ran the project's tests."));
  if (reports.length === 0) {
    main.append(h("p", {}, "No done reports yet."));
    return;
  }
  const body = h("tbody");
  for (const r of reports) {
    body.append(
      h("tr", {},
        h("td", { "data-label": "Report" }, h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(r.threadId)}` }, r.summary.split("\n")[0].slice(0, 120))),
        h("td", { "data-label": "Check" }, statusOf(DONE_STATES, r.status)),
        h("td", { "data-label": "Reported" }, time(r.createdAt))),
    );
  }
  main.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Report"), h("th", { scope: "col" }, "Check"), h("th", { scope: "col" }, "Reported"))), body)));
}

/**
 * What the done-check found for one report.
 * @param {any} r
 */
function evidenceCard(r) {
  const c = r.doneCheck;
  const card = h("article", { class: `card${r.status === "contradicted" ? " needs" : ""}` },
    h("h2", {}, "What the checks found"),
    h("p", {}, statusOf(DONE_STATES, r.status)));
  if (c.testRun) {
    const t = c.testRun;
    const passed = t.total - t.failed - t.skipped;
    card.append(h("p", {}, `Tests re-run with `, h("code", {}, t.command), `: ${String(passed)} passed, ${String(t.failed)} failed, ${String(t.skipped)} skipped.`));
    if (t.failedNames.length > 0) {
      const names = h("ul");
      for (const n of t.failedNames) names.append(h("li", {}, n));
      card.append(h("p", { class: "meta" }, "Failing tests:"), names);
    }
  }
  if (c.findings.length > 0) {
    const list = h("ul");
    for (const f of c.findings) {
      list.append(h("li", {},
        f.severity === "block" ? status("Contradicts the report", "bad", "✕") : status("Worth a look", "warn", "?"),
        " ", h("code", {}, f.line === undefined ? f.file : `${f.file}:${String(f.line)}`), ` ${f.message}`));
    }
    card.append(h("h3", {}, "Findings"), list);
    if (c.omitted > 0) card.append(h("p", { class: "meta" }, `${String(c.omitted)} more findings are not shown.`));
  }
  if (c.problems.length > 0) {
    const list = h("ul");
    for (const p of c.problems) list.append(h("li", {}, p));
    card.append(h("h3", {}, "Not checked"), list);
  }
  if (c.base) card.append(h("p", { class: "meta" }, "Compared with commit ", h("code", {}, c.base.slice(0, 12))));
  return card;
}

/** @param {any} from */
function senderText(from) {
  if (from.role === "human") return "A person";
  return from.memberName ? `${from.memberName}'s agent (${from.role})` : `Agent (${from.role})`;
}

/** @param {unknown} refs */
function refsList(refs) {
  if (!Array.isArray(refs) || refs.length === 0) return null;
  const list = h("ul");
  for (const r of refs) {
    if (r && typeof r === "object") {
      const o = /** @type {Record<string, unknown>} */ (r);
      const where = [o["path"], o["lines"]].filter((x) => x !== undefined && x !== null).join(":");
      list.append(h("li", {}, h("code", {}, where || JSON.stringify(o)), o["commit"] ? ` at ${String(o["commit"])}` : "", o["note"] ? ` — ${String(o["note"])}` : "",
        o["excerpt"] ? h("pre", { class: "body" }, h("code", {}, String(o["excerpt"]))) : null));
    }
  }
  return h("div", {}, h("p", { class: "meta" }, "Code referred to. Any lines shown here were sent with the message:"), list);
}

/** @param {unknown} cohortRefs */
function cohortList(cohortRefs) {
  if (!Array.isArray(cohortRefs) || cohortRefs.length === 0) return null;
  const list = h("ul");
  for (const r of cohortRefs) {
    const id = typeof r === "string" ? r : r && typeof r === "object" ? String(/** @type {Record<string, unknown>} */ (r)["id"] ?? JSON.stringify(r)) : String(r);
    list.append(h("li", {}, h("code", {}, id)));
  }
  return h("div", { class: "card" },
    h("p", {}, h("strong", {}, "Based on team decisions")),
    h("p", { class: "hint" }, "This message relies on these decisions from Cohort, your team memory. Countersign keeps only the ids; open them in Cohort to read the full decision."),
    list);
}

/** @param {unknown} report */
function gateNote(report) {
  if (!report || typeof report !== "object") return null;
  // A message with a secret or a private path is never sent, so shortening is all there is to report.
  const trimmed = /** @type {Record<string, unknown>} */ (report)["trimmedExcerpts"];
  if (!Array.isArray(trimmed) || trimmed.length === 0) return null;
  return h("p", { class: "meta" }, `Privacy check: long code from ${trimmed.join(", ")} was shortened before sending.`);
}

/** @param {string} base @param {string} projectId @param {string} threadId @param {boolean} isLead */
async function renderThread(base, projectId, threadId, isLead) {
  const view = await api(`${base}/threads/${encodeURIComponent(threadId)}`);
  page(view.thread.subject || `${String(view.thread.kind)} thread`);
  main.append(
    h("p", {}, h("a", { href: `#/p/${encodeURIComponent(projectId)}/threads` }, "Back to all threads")),
    h("p", { class: "meta" }, statusOf(THREAD_STATES, view.thread.state), " · started ", time(view.thread.createdAt), view.thread.archived ? " · archived" : ""),
  );
  for (const e of view.escalations) main.append(escalationCard(base, projectId, e, isLead));
  for (const r of view.doneReports) main.append(evidenceCard(r));
  const list = h("ol", { class: "stack" });
  list.setAttribute("aria-label", "Messages, oldest first");
  for (const m of view.messages) {
    list.append(
      h("li", { class: "card" },
        h("p", { class: "meta" }, h("strong", {}, senderText(m.from)), ` · ${String(m.type)}`, m.toRole ? ` to ${String(m.toRole)}` : "", " · ", time(m.createdAt)),
        h("p", { class: "body" }, m.body),
        refsList(m.refs),
        cohortList(m.cohortRefs),
        gateNote(m.gateReport)),
    );
  }
  main.append(list, threadActions(base, projectId, view.thread, isLead));
}

/** @param {string} base @param {string} projectId @param {any} t @param {boolean} isLead */
function threadActions(base, projectId, t, isLead) {
  const err = errorSlot();
  const url = `${base}/threads/${encodeURIComponent(t.id)}`;
  const save = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Export this thread"));
  save.addEventListener("click", () =>
    act(save, err, async () => {
      const file = new Blob([JSON.stringify(await api(`${url}/export`, {}), null, 2)], { type: "application/json" });
      const link = /** @type {HTMLAnchorElement} */ (h("a", { href: URL.createObjectURL(file), download: `${t.id}.json` }));
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      announce("Thread exported.");
    }),
  );
  const row = h("div", { class: "row" }, save);
  if (isLead) {
    const remove = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Delete this thread"));
    remove.addEventListener("click", () =>
      act(remove, err, async () => {
        if (!confirm("Delete this thread for good, with its messages, reports and lesson drafts? Lessons already in Cohort stay there.")) return;
        await api(`${url}/delete`, {});
        announce("Thread deleted.");
        location.hash = `#/p/${encodeURIComponent(projectId)}/threads`;
      }),
    );
    const move = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, t.archived ? "Move back to all threads" : "Archive this thread"));
    move.addEventListener("click", () =>
      act(move, err, async () => {
        await api(`${url}/${t.archived ? "unarchive" : "archive"}`, {});
        announce(t.archived ? "Thread moved back." : "Thread archived.");
        await render(false);
      }),
    );
    row.append(move, remove);
  }
  return h("div", {}, err, row);
}

/** @param {string} base @param {boolean} isLead */
async function renderPeople(base, isLead) {
  const view = await api(`${base}/people`);
  page("People and agents");
  if (!isLead) main.append(h("p", { class: "hint" }, "Only a lead of this project can invite people or manage tokens."));
  const notice = h("div", { "aria-live": "polite" });
  main.append(notice);

  /**
   * Show a one-time notice (a new token or invite link) after the page redraws.
   * @param {HTMLElement} el
   */
  const reveal = async (el) => {
    pendingNotice = el;
    await render(false);
  };
  if (pendingNotice) {
    const el = pendingNotice;
    pendingNotice = null;
    notice.replaceChildren(el);
    el.focus();
  }

  for (const m of view.members) {
    const card = h("article", { class: "card" },
      h("h2", {}, m.displayName),
      h("p", { class: "meta" }, `Role: ${String(m.humanRole)} · `,
        m.hasLogin ? status("Has logged in", "ok", "✓") : m.invitePending ? status("Invite sent, not used yet", "warn", "⏳") : status("No login yet", "muted", "–")));
    card.append(agentsTable(base, m.agents, isLead, reveal));
    if (isLead) card.append(memberControls(base, m, view.roles, reveal));
    main.append(card);
  }
  if (view.background.length > 0) {
    main.append(h("h2", {}, "Background agents"), agentsTable(base, view.background, isLead, reveal));
  }
  if (isLead) main.append(addPersonForm(base, reveal));
}

/**
 * @param {string} base @param {any[]} agents @param {boolean} isLead
 * @param {(el: HTMLElement) => Promise<void>} reveal
 */
function agentsTable(base, agents, isLead, reveal) {
  if (agents.length === 0) return h("p", { class: "meta" }, "No agent tokens yet.");
  const body = h("tbody");
  for (const a of agents) {
    const cohort = COHORT_STATES[a.cohortStatus] ?? COHORT_STATES["unknown"];
    const cells = [
      h("td", { "data-label": "Agent role" }, a.role, h("span", { class: "meta" }, ` (${String(a.kind)})`)),
      h("td", { "data-label": "Token" }, a.revokedAt ? status("Revoked", "muted", "–") : status("Active", "ok", "✓")),
      h("td", { "data-label": "Team memory" }, statusOf(COHORT_STATES, a.cohortStatus), h("br"), h("span", { class: "meta" }, cohort ? cohort[3] : "")),
    ];
    if (isLead) {
      const err = errorSlot();
      const cell = h("td", { "data-label": "Action" });
      if (!a.revokedAt) {
        const b = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "danger" }, `Revoke ${String(a.role)} token`));
        b.addEventListener("click", () =>
          act(b, err, async () => {
            if (!confirm("Revoke this token? The agent stops working until it gets a new one.")) return;
            await api(`${base}/agents/${encodeURIComponent(a.id)}/revoke`, {});
            await reveal(h("p", { tabindex: "-1" }, "Token revoked."));
          }),
        );
        cell.append(b, err);
      }
      cells.push(cell);
    }
    body.append(h("tr", {}, ...cells));
  }
  const head = h("tr", {}, h("th", { scope: "col" }, "Agent role"), h("th", { scope: "col" }, "Token"), h("th", { scope: "col" }, "Team memory"), isLead ? h("th", { scope: "col" }, "Action") : null);
  return h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, head), body));
}

/**
 * @param {string} base @param {any} m @param {string[]} roles
 * @param {(el: HTMLElement) => Promise<void>} reveal
 */
function memberControls(base, m, roles, reveal) {
  const err = errorSlot();
  const box = h("details", {}, h("summary", {}, `Manage ${String(m.displayName)}`));

  const agentRole = h("select", {}, ...roles.map((r) => h("option", { value: r, selected: r === "engineer" }, r)));
  const issue = /** @type {HTMLButtonElement} */ (h("button", { type: "button" }, "Create an agent token"));
  issue.addEventListener("click", () =>
    act(issue, err, async () => {
      const out = await api(`${base}/agents`, { memberId: m.id, role: /** @type {HTMLSelectElement} */ (agentRole).value, kind: "interactive" });
      await reveal(showOnce("New agent token (shown once)", out.token, "Give this to the person privately. They run the connect command with it in their project folder."));
    }),
  );
  box.append(h("div", { class: "row" }, field("Agent role", agentRole), issue));

  const humanRole = h("select", {}, ...["lead", "engineer", "observer"].map((r) => h("option", { value: r, selected: r === m.humanRole }, r)));
  const change = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Change role"));
  change.addEventListener("click", () =>
    act(change, err, async () => {
      await api(`${base}/members/${encodeURIComponent(m.id)}/role`, { humanRole: /** @type {HTMLSelectElement} */ (humanRole).value });
      announce("Role changed.");
      await render(false);
    }),
  );
  box.append(h("div", { class: "row" }, field("Person's role", humanRole), change));

  if (!m.hasLogin) {
    const inv = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Create a new invite link"));
    inv.addEventListener("click", () =>
      act(inv, err, async () => {
        const out = await api(`${base}/members/${encodeURIComponent(m.id)}/invite`, {});
        await reveal(showOnce("New invite link (shown once)", inviteUrl(out.invite.token), "Send it to the person privately. Older links for them stop working."));
      }),
    );
    box.append(h("div", { class: "row" }, inv));
  }
  box.append(err);
  return box;
}

/** @param {string} token */
function inviteUrl(token) {
  return `${location.origin}/#/invite/${encodeURIComponent(token)}`;
}

/** @param {string} base @param {(el: HTMLElement) => Promise<void>} reveal */
function addPersonForm(base, reveal) {
  const name = h("input", { name: "display-name", autocomplete: "off" });
  const role = h("select", { name: "human-role" }, h("option", { value: "engineer" }, "engineer"), h("option", { value: "lead" }, "lead"), h("option", { value: "observer" }, "observer"));
  const err = errorSlot();
  const submit = /** @type {HTMLButtonElement} */ (h("button", { type: "submit" }, "Add person and create invite link"));
  const form = h("form", { novalidate: true }, h("h2", {}, "Add a person"), field("Name", name), field("Role", role), err, submit);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void act(submit, err, async () => {
      const out = await api(`${base}/members`, {
        displayName: /** @type {HTMLInputElement} */ (name).value,
        humanRole: /** @type {HTMLSelectElement} */ (role).value,
      });
      await reveal(showOnce("Invite link (shown once)", inviteUrl(out.invite.token), "Send it to the person privately. It works once and expires in 7 days."));
    });
  });
  return form;
}

/** @type {Record<string, string>} */
const ACTION_WORDS = {
  "project.create": "created the project",
  "member.create": "added a person",
  "member.role": "changed a person's role",
  "invite.create": "created an invite link",
  "invite.accept": "accepted an invite",
  "agent.create": "created an agent token",
  "agent.revoke": "revoked an agent token",
  "done.report": "reported finished work",
  "escalation.create": "raised an escalation",
  "escalation.resolve": "settled an escalation with a ruling",
  "escalation.dismiss": "dismissed an escalation",
  "lesson.create": "drafted a lesson",
  "lesson.approve": "approved a lesson",
  "lesson.edit": "edited a lesson",
  "lesson.dismiss": "dismissed a lesson",
  "lesson.retry": "retried a lesson",
  "project.cap": "changed a limit",
  "project.cohort_required": "changed the team memory setting",
  "project.retention": "changed how long threads are kept",
  "thread.export": "exported a thread",
  "thread.archive": "archived a thread",
  "thread.unarchive": "moved a thread out of the archive",
  "thread.delete": "deleted a thread",
  "thread.expire": "deleted a thread past its keeping time",
};

/** @param {string} action */
function actionText(action) {
  if (ACTION_WORDS[action]) return ACTION_WORDS[action];
  if (action.endsWith(".denied")) return `was refused: ${action.slice(0, -".denied".length)}`;
  return action;
}

/** @param {string} base */
async function renderAudit(base) {
  page("Audit log");
  main.append(h("p", { class: "hint" }, "Everything that happened in this project, newest first. Entries are never changed or deleted."));
  const body = h("tbody");
  const table = h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "When"), h("th", { scope: "col" }, "Who"), h("th", { scope: "col" }, "What"), h("th", { scope: "col" }, "On"))), body));
  const more = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary" }, "Show older entries"));
  const err = errorSlot();
  /** @type {number | undefined} */
  let before;
  const load = async () => {
    const q = before === undefined ? "" : `&before=${String(before)}`;
    const { lines } = await api(`${base}/audit?limit=100${q}`);
    for (const l of lines) {
      body.append(h("tr", {}, h("td", { "data-label": "When" }, time(l.at)), h("td", { "data-label": "Who" }, h("code", {}, l.actor)), h("td", { "data-label": "What" }, actionText(l.action)), h("td", { "data-label": "On" }, h("code", {}, l.target))));
    }
    if (lines.length > 0) before = lines[lines.length - 1].seq;
    more.hidden = lines.length < 100;
  };
  more.addEventListener("click", () => act(more, err, load));
  main.append(table, err, more);
  await load();
}

/** @type {Record<string, [string, string]>} */
const CAP_WORDS = {
  exchangesPerThread: ["Agent replies per thread before a person is asked", "After this many replies in one thread, the next one escalates to a person."],
  messagesPerHour: ["Messages per agent per hour", "Stops a runaway agent from flooding the team."],
  messageBytes: ["Largest message, in bytes", "Longer messages are refused. Share code by reference instead."],
  lessonsPerDay: ["Lesson suggestions per project per day", "Limits how many lesson drafts agents can suggest."],
};

/** @param {string} base @param {boolean} isLead */
async function renderSettings(base, isLead) {
  const view = await api(`${base}/settings`);
  page(`Settings · ${view.name}`);
  if (!isLead) main.append(h("p", { class: "hint" }, "Only a lead of this project can change settings."));

  main.append(h("h2", {}, "Team memory"));
  const req = /** @type {HTMLInputElement} */ (h("input", { type: "checkbox", id: "cohort-required", disabled: !isLead }));
  req.checked = view.cohortRequired;
  const cohortErr = errorSlot();
  const save = /** @type {HTMLButtonElement} */ (h("button", { type: "button", disabled: !isLead }, "Save team memory setting"));
  save.addEventListener("click", () =>
    act(save, cohortErr, async () => {
      await api(`${base}/settings/cohort`, { required: req.checked });
      announce("Team memory setting saved.");
    }),
  );
  main.append(
    h("div", { class: "row" }, req, h("label", { for: "cohort-required" }, "Require Cohort team memory in every agent session")),
    h("p", { class: "hint" }, "When on, a session without Cohort is told to stop and set it up."),
    cohortErr,
    save,
  );

  main.append(h("h2", {}, "Keeping threads"));
  const days = /** @type {HTMLInputElement} */ (h("input", { type: "number", min: "1", max: "3650", step: "1", disabled: !isLead }));
  if (view.retentionDays !== null) days.value = String(view.retentionDays);
  const daysErr = errorSlot();
  const saveDays = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary", disabled: !isLead }, "Save keeping time"));
  saveDays.addEventListener("click", () =>
    act(saveDays, daysErr, async () => {
      if (days.value !== "" && !confirm(`Threads will be deleted for good ${days.value} day(s) after their last message. Continue?`)) return;
      await api(`${base}/settings/retention`, { days: days.value === "" ? "forever" : Number(days.value) });
      announce("Keeping time saved.");
    }),
  );
  main.append(
    h("div", { class: "row" },
      field("Days to keep a thread after its last message", days, "Leave empty to keep threads until someone deletes them. Archived threads and threads that still need a person are never deleted automatically."),
      saveDays),
    daysErr,
  );

  main.append(h("h2", {}, "Limits"));
  for (const [name, value] of Object.entries(view.caps)) {
    const words = CAP_WORDS[name] ?? [name, ""];
    const input = /** @type {HTMLInputElement} */ (h("input", { type: "number", min: "1", step: "1", disabled: !isLead }));
    input.value = String(value);
    const err = errorSlot();
    const b = /** @type {HTMLButtonElement} */ (h("button", { type: "button", class: "secondary", disabled: !isLead }, `Save: ${words[0]}`));
    b.addEventListener("click", () =>
      act(b, err, async () => {
        await api(`${base}/settings/caps`, { name, value: Number(input.value) });
        announce("Limit saved.");
      }),
    );
    main.append(h("div", { class: "row" }, field(words[0], input, `${words[1]} Default: ${String(view.defaultCaps[name])}.`), b), err);
  }

  main.append(h("h2", {}, "Agent roles"), h("p", { class: "hint" }, "Who each agent role may message, and what it may answer."));
  const body = h("tbody");
  for (const r of view.roles) {
    const p = r.policy;
    const to = !p ? "nobody (no policy)" : Array.isArray(p.canMessage) ? p.canMessage.join(", ") : p.canMessage;
    body.append(h("tr", {}, h("td", { "data-label": "Role" }, r.name), h("td", { "data-label": "May message" }, to), h("td", { "data-label": "May answer" }, p ? String(p.canAnswer).replace("_", " ") : "nothing")));
  }
  main.append(h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "Role"), h("th", { scope: "col" }, "May message"), h("th", { scope: "col" }, "May answer"))), body)));
}

// ---------------------------------------------------------------------------- start

async function start() {
  const [first] = route();
  if (first !== "invite") {
    try {
      session = await api("session");
    } catch {
      session = null;
    }
  }
  window.addEventListener("hashchange", () => void render());
  // The skip link must not change the hash, which drives navigation.
  document.querySelector(".skip")?.addEventListener("click", (e) => {
    e.preventDefault();
    main.focus();
  });
  await render();
}

void start();

// A module, so its names never collide with browser globals.
export {};
