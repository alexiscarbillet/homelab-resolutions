const $ = (id) => document.getElementById(id);

let me = null;
let people = [];
let year = null;
let years = [];
let objectives = [];
// The objective being edited (null: a new one) or receiving progress.
let editing = null;
let tracking = null;

function make(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function button(label, className, handler, attributes = {}) {
  const node = make("button", className, label);
  node.type = "button";
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.addEventListener("click", handler);
  return node;
}

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function showMessage(node, message) {
  node.textContent = message;
  node.hidden = !message;
}

const nameOf = (person) => people.find(({ id }) => id === person)?.name ?? person;

// The browser's own date: progress is counted on the household's days, not the server's.
function today() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

const formatDay = (day) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" })
  .format(new Date(`${day}T12:00:00Z`));
const unitOf = (objective, count) => objective.unit || (count === 1 ? "time" : "times");

// Where a counted resolution stands against an even pace through the year.
function pace(objective) {
  const { done, target } = objective;
  const now = new Date();
  if (done >= target) return { text: "Target reached", state: "reached" };
  if (objective.year > now.getFullYear()) return { text: "Starts on 1 January", state: "future" };
  if (objective.year < now.getFullYear()) return { text: `Ended at ${done} of ${target}`, state: "behind" };
  const start = new Date(objective.year, 0, 1);
  const end = new Date(objective.year + 1, 0, 1);
  const expected = target * ((now - start) / (end - start));
  const behind = Math.floor(expected - done);
  if (behind < 1) return { text: "On pace", state: "on-pace" };
  return { text: `${behind} ${unitOf(objective, behind)} behind an even pace`, state: "behind" };
}

function renderProgress(objective, own) {
  const box = make("div", "progress");
  const ratio = Math.min(1, objective.done / objective.target);
  const bar = make("div", "bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", String(objective.target));
  bar.setAttribute("aria-valuenow", String(objective.done));
  bar.setAttribute("aria-label", `${objective.done} of ${objective.target} ${unitOf(objective, objective.target)}`);
  const fill = make("span");
  fill.style.width = `${Math.round(ratio * 100)}%`;
  bar.append(fill);
  const { text, state } = pace(objective);
  const line = make("div", "progress-line");
  line.append(
    make("strong", "", `${objective.done} / ${objective.target} ${unitOf(objective, objective.target)}`),
    make("span", `pace pace-${state}`, text)
  );
  box.append(bar, line);

  if (own) {
    const actions = make("div", "progress-actions");
    // "+1 today" only when today is in the resolution's year (in December the page shows next year).
    if (today().startsWith(String(objective.year))) {
      actions.append(button("+1 today", "button button-primary button-small",
        () => addProgress(objective, { amount: 1, doneOn: today() }), { "aria-label": `Add 1 today to ${objective.title}` }));
    }
    actions.append(button("Add…", "button button-small", () => openProgress(objective)));
    box.append(actions);
  }
  if (objective.progress.length) {
    const history = make("details", "history");
    history.append(make("summary", "", `History (${objective.progress.length})`));
    const list = make("ul");
    for (const entry of objective.progress) {
      const item = make("li");
      item.append(make("span", "history-day", formatDay(entry.doneOn)), make("span", "history-amount", `+${entry.amount}`));
      item.append(make("span", "history-note", entry.note));
      if (own) {
        item.append(button("×", "text-button text-button-danger", () => removeProgress(objective, entry),
          { "aria-label": `Remove the progress of ${formatDay(entry.doneOn)}` }));
      }
      list.append(item);
    }
    history.append(list);
    box.append(history);
  }
  return box;
}

function renderObjective(objective, own) {
  const card = make("article", `objective${objective.achieved ? " objective-achieved" : ""}`);
  const heading = make("div", "objective-heading");
  heading.append(make("h3", "", objective.title));
  if (own) {
    const actions = make("div", "objective-actions");
    actions.append(
      button("Edit", "text-button", () => openObjective(objective)),
      button("Delete", "text-button text-button-danger", () => removeObjective(objective))
    );
    heading.append(actions);
  }
  card.append(heading);
  if (objective.notes) card.append(make("p", "objective-notes", objective.notes));

  if (objective.target !== null) {
    card.append(renderProgress(objective, own));
  } else if (own) {
    const label = make("label", "check achieved-toggle");
    const box = make("input");
    box.type = "checkbox";
    box.checked = objective.achieved;
    box.addEventListener("change", () => setAchieved(objective, box.checked));
    label.append(box, document.createTextNode(" Achieved"));
    card.append(label);
  } else {
    card.append(make("p", `status${objective.achieved ? " status-done" : ""}`, objective.achieved ? "✓ Achieved" : "Not achieved yet"));
  }
  return card;
}

function render() {
  $("year-title").textContent = String(year);
  const options = [...new Set([...years, year, new Date().getFullYear(), new Date().getFullYear() + 1])].sort();
  $("year").replaceChildren(...options.map((value) => {
    const option = make("option", "", String(value));
    option.value = String(value);
    option.selected = value === year;
    return option;
  }));
  $("intro-copy").textContent = me.person
    ? `Each of you sets their own resolutions and reads the other's. Count the ones you can, like playing ping pong 20 times in ${year}.`
    : "Your certificate is not linked to one of the two people: you can only read.";

  // One's own column first.
  const order = [...people].sort((a, b) => (b.id === me.person) - (a.id === me.person));
  $("people").replaceChildren(...order.map((person) => {
    const own = person.id === me.person;
    const mine = objectives.filter((objective) => objective.person === person.id);
    const column = make("section", `person${own ? " person-own" : ""}`);
    column.setAttribute("aria-label", `${person.name}'s resolutions`);
    const head = make("div", "person-heading");
    const titles = make("div");
    titles.append(make("h2", "", own ? `Your resolutions` : `${person.name}'s resolutions`));
    const achieved = mine.filter((objective) => objective.achieved).length;
    titles.append(make("p", "person-summary", mine.length
      ? `${achieved} of ${mine.length} achieved`
      : own ? "Nothing yet for this year." : `${person.name} has none for this year yet.`));
    head.append(titles);
    if (own) head.append(button("+ Add", "button button-primary", () => openObjective(null)));
    column.append(head);
    for (const objective of mine) column.append(renderObjective(objective, own));
    return column;
  }));
}

async function load() {
  try {
    const data = await request(`/api/objectives?year=${year}`);
    years = data.years;
    objectives = data.objectives;
    showMessage($("page-error"), "");
    render();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

// One objective changed: replace it and draw again.
function replaceObjective(objective) {
  objectives = objectives.map((item) => item.id === objective.id ? objective : item);
  render();
}

async function addProgress(objective, body) {
  try {
    replaceObjective((await request(`/api/objectives/${encodeURIComponent(objective.id)}/progress`, { method: "POST", body })).objective);
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

async function removeProgress(objective, entry) {
  if (!window.confirm(`Remove +${entry.amount} of ${formatDay(entry.doneOn)}?`)) return;
  try {
    replaceObjective((await request(`/api/progress/${encodeURIComponent(entry.id)}`, { method: "DELETE" })).objective);
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

async function setAchieved(objective, achieved) {
  try {
    replaceObjective((await request(`/api/objectives/${encodeURIComponent(objective.id)}`, { method: "PUT", body: { achieved } })).objective);
  } catch (error) {
    showMessage($("page-error"), error.message);
    render();
  }
}

async function removeObjective(objective) {
  if (!window.confirm(`Delete "${objective.title}" and its progress? This cannot be undone.`)) return;
  try {
    await request(`/api/objectives/${encodeURIComponent(objective.id)}`, { method: "DELETE" });
    await load();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
}

// ---------------------------------------------------------------- dialogs

function openObjective(objective) {
  editing = objective;
  $("objective-heading").textContent = objective ? "Edit the resolution" : `New resolution for ${year}`;
  $("objective-submit").textContent = objective ? "Save" : "Add";
  $("objective-title").value = objective?.title ?? "";
  $("objective-counted").checked = objective ? objective.target !== null : false;
  $("objective-target").value = objective?.target ?? "";
  $("objective-unit").value = objective?.unit ?? "";
  $("objective-notes").value = objective?.notes ?? "";
  $("target-row").hidden = !$("objective-counted").checked;
  $("objective-target").required = $("objective-counted").checked;
  showMessage($("objective-error"), "");
  $("objective-dialog").showModal();
  $("objective-title").focus();
}

$("objective-counted").addEventListener("change", () => {
  $("target-row").hidden = !$("objective-counted").checked;
  $("objective-target").required = $("objective-counted").checked;
  if ($("objective-counted").checked) $("objective-target").focus();
});
$("objective-cancel").addEventListener("click", () => $("objective-dialog").close());
$("objective-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const counted = $("objective-counted").checked;
  const body = {
    title: $("objective-title").value,
    notes: $("objective-notes").value,
    target: counted ? Number($("objective-target").value) : null,
    unit: counted ? $("objective-unit").value : ""
  };
  if (editing && !counted && editing.target !== null && editing.progress.length
    && !window.confirm("Stop counting? The progress saved so far stays, but is no longer shown.")) {
    return;
  }
  try {
    if (editing) {
      replaceObjective((await request(`/api/objectives/${encodeURIComponent(editing.id)}`, { method: "PUT", body })).objective);
    } else {
      await request("/api/objectives", { method: "POST", body: { ...body, year } });
      await load();
    }
    $("objective-dialog").close();
  } catch (error) {
    showMessage($("objective-error"), error.message);
  }
});

function openProgress(objective) {
  tracking = objective;
  $("progress-subtitle").textContent = objective.title;
  $("progress-amount").value = "1";
  const day = today();
  $("progress-day").min = `${objective.year}-01-01`;
  $("progress-day").max = `${objective.year}-12-31`;
  $("progress-day").value = day.startsWith(String(objective.year)) ? day : `${objective.year}-01-01`;
  $("progress-note").value = "";
  showMessage($("progress-error"), "");
  $("progress-dialog").showModal();
  $("progress-amount").select();
}

$("progress-cancel").addEventListener("click", () => $("progress-dialog").close());
$("progress-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const body = { amount: Number($("progress-amount").value), doneOn: $("progress-day").value, note: $("progress-note").value };
    replaceObjective((await request(`/api/objectives/${encodeURIComponent(tracking.id)}/progress`, { method: "POST", body })).objective);
    $("progress-dialog").close();
  } catch (error) {
    showMessage($("progress-error"), error.message);
  }
});

$("edit-name").addEventListener("click", () => {
  $("name").value = nameOf(me.person);
  showMessage($("name-error"), "");
  $("names").showModal();
  $("name").select();
});
$("names-cancel").addEventListener("click", () => $("names").close());
$("names-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ({ people } = await request(`/api/people/${me.person}`, { method: "PUT", body: { name: $("name").value } }));
    $("names").close();
    drawName();
    render();
  } catch (error) {
    showMessage($("name-error"), error.message);
  }
});

function drawName() {
  $("edit-name").hidden = !me.person;
  if (me.person) $("edit-name").textContent = `${nameOf(me.person)} ✎`;
}

function changeYear(value) {
  if (!Number.isInteger(value) || value < 2000 || value > 2100) return;
  year = value;
  history.replaceState(null, "", `?year=${year}`);
  load();
}

$("year").addEventListener("change", () => changeYear(Number($("year").value)));
$("year-previous").addEventListener("click", () => changeYear(year - 1));
$("year-next").addEventListener("click", () => changeYear(year + 1));

async function start() {
  try {
    const data = await request("/api/me");
    me = data.user;
    people = data.people;
  } catch (error) {
    showMessage($("page-error"), error.message);
    return;
  }
  // In December, the resolutions to write are next year's.
  const now = new Date();
  const asked = Number(new URLSearchParams(location.search).get("year"));
  year = Number.isInteger(asked) && asked >= 2000 && asked <= 2100 ? asked
    : now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
  $("intro").hidden = false;
  drawName();
  await load();
}

start();
