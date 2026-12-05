const elements = {
  repoName: document.querySelector("#repo-name"),
  issueTotal: document.querySelector("#issue-total"),
  inboxCards: document.querySelector("#inbox-cards"),
  readyCards: document.querySelector("#ready-cards"),
  workingCards: document.querySelector("#working-cards"),
  doneCards: document.querySelector("#done-cards"),
  composeDialog: document.querySelector("#compose-dialog"),
  composeForm: document.querySelector("#compose-form"),
  composeTo: document.querySelector("#compose-to"),
  composeSubject: document.querySelector("#compose-subject"),
  composeMessage: document.querySelector("#compose-message"),
  composeFeedback: document.querySelector("#compose-feedback"),
  saveRequest: document.querySelector("#save-request"),
  resultDialog: document.querySelector("#result-dialog"),
};

let board = null;
let selectedIssue = null;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) =>
    ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character]);
}

function formatAge(value) {
  const days = Math.max(
    0,
    Math.floor((Date.now() - Date.parse(value)) / 86_400_000),
  );
  if (days === 0) return "updated today";
  if (days === 1) return "updated yesterday";
  return `updated ${days}d ago`;
}

function renderIssue(issue, breakdown) {
  return `<article class="issue-card" data-issue="${issue.number}" tabindex="0" role="button" aria-label="Write a request for issue ${issue.number}: ${
    escapeHtml(issue.title)
  }">
    <div class="card-meta"><span>#${issue.number} · ${
    escapeHtml(issue.author)
  }</span><span class="score">${breakdown.total} fit</span></div>
    <h3>${escapeHtml(issue.title)}</h3>
    <div class="issue-labels">${
    issue.labels.slice(0, 3).map((label) =>
      `<span class="label-chip">${escapeHtml(label)}</span>`
    ).join("")
  }</div>
    <div class="card-foot"><span>${
    formatAge(issue.updatedAt)
  }</span><span>${issue.commentCount} comments</span></div>
  </article>`;
}

function stageFor(request) {
  if (request.status === "working") return "working";
  if (request.status === "done") return "done";
  return "ready";
}

function renderRequest(request) {
  const statusLabel = request.status === "failed"
    ? "needs attention"
    : request.status;
  const isWorking = request.status === "working";
  const outputButton = request.artifactPath
    ? `<button class="small-button" data-artifact="${request.id}">View output</button>`
    : "";
  const implementButton = request.planFilePath && request.status === "review"
    ? `<button class="small-button primary-mini" data-run="loop" ${
      isWorking ? "disabled" : ""
    }>Implement plan</button>`
    : "";
  const actionButtons = request.status === "done"
    ? outputButton
    : `${outputButton}<button class="small-button" data-run="research" ${
      isWorking ? "disabled" : ""
    }>Research</button>
       <button class="small-button" data-run="plan" ${
      isWorking ? "disabled" : ""
    }>Plan</button>
       ${implementButton}
       <button class="small-button primary-mini" data-run="kickstart" ${
      isWorking ? "disabled" : ""
    }>Kickstart</button>`;
  const error = request.error
    ? `<p class="request-error">${escapeHtml(request.error)}</p>`
    : "";
  return `<article class="request-card" data-request="${request.id}">
    <div class="request-topline"><span class="request-subject">${
    escapeHtml(request.subject)
  }</span><span class="status-chip ${isWorking ? "running" : ""}">${
    isWorking ? "running" : escapeHtml(statusLabel)
  }</span></div>
    <div class="card-meta"><span>#${request.issueNumber} · ${
    escapeHtml(request.issueTitle)
  }</span><span>${formatAge(request.updatedAt)}</span></div>
    <p>${escapeHtml(request.message)}</p>${error}
    <div class="request-actions">${actionButtons}</div>
  </article>`;
}

function updateCount(selector, count) {
  document.querySelector(selector).textContent = String(count);
}

function renderBoard() {
  const requestedIssueNumbers = new Set(
    board.requests.map((request) => request.issueNumber),
  );
  const inbox = board.issues.filter(({ issue }) =>
    !requestedIssueNumbers.has(issue.number)
  );
  const groups = { ready: [], working: [], done: [] };
  for (const request of board.requests) groups[stageFor(request)].push(request);

  elements.repoName.textContent =
    `${board.repository.owner}/${board.repository.name}`;
  elements.issueTotal.textContent = `${board.issues.length} open issues`;
  elements.inboxCards.innerHTML = inbox.map(({ issue, breakdown }) =>
    renderIssue(issue, breakdown)
  ).join("");
  elements.readyCards.innerHTML = groups.ready.map(renderRequest).join("");
  elements.workingCards.innerHTML = groups.working.map(renderRequest).join("");
  elements.doneCards.innerHTML = groups.done.map(renderRequest).join("");

  for (
    const [key, count] of Object.entries({
      inbox: inbox.length,
      ...Object.fromEntries(
        Object.entries(groups).map((
          [name, requests],
        ) => [name, requests.length]),
      ),
    })
  ) {
    updateCount(`#column-${key}-count`, count);
  }
  updateCount("#inbox-count", inbox.length);
  updateCount("#ready-count", groups.ready.length);
  updateCount("#done-count", groups.done.length);
  document.querySelector("#inbox-empty").hidden = inbox.length !== 0;
  document.querySelector("#ready-empty").hidden = groups.ready.length !== 0;
  document.querySelector("#working-empty").hidden = groups.working.length !== 0;
  document.querySelector("#done-empty").hidden = groups.done.length !== 0;
  document.querySelector("#new-request-button").disabled =
    board.issues.length === 0;
}

async function loadBoard() {
  const errorBanner = document.querySelector("#load-error");
  errorBanner.hidden = true;
  try {
    const response = await fetch("/api/board");
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error ?? "Could not load the issue board.");
    }
    board = data;
    renderBoard();
  } catch (error) {
    errorBanner.textContent =
      `${error.message} Check that this app is running inside a GitHub checkout and that GitHub authentication is configured.`;
    errorBanner.hidden = false;
    elements.issueTotal.textContent = "Could not load issues";
  }
}

function openComposer(issue = null) {
  selectedIssue = issue;
  elements.composeFeedback.textContent = "";
  elements.composeForm.reset();
  elements.composeTo.textContent = issue
    ? `${board.repository.owner}/${board.repository.name} · #${issue.number} · ${issue.title}`
    : "Choose an issue from your inbox";
  elements.composeSubject.value = issue ? `Improve ${issue.title}` : "";
  elements.saveRequest.disabled = !issue;
  elements.composeDialog.showModal();
  if (issue) elements.composeMessage.focus();
}

async function saveRequest(event) {
  event.preventDefault();
  if (!selectedIssue) return;
  elements.saveRequest.disabled = true;
  elements.composeFeedback.textContent = "Saving request…";
  const response = await fetch("/api/requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      issueNumber: selectedIssue.number,
      subject: elements.composeSubject.value,
      message: elements.composeMessage.value,
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    elements.composeFeedback.textContent = result.error ??
      "Could not save request.";
    elements.saveRequest.disabled = false;
    return;
  }
  elements.composeDialog.close();
  await loadBoard();
}

function showResult({ title, summary, artifactPath, error }) {
  document.querySelector("#result-title").textContent = title;
  document.querySelector("#result-summary").textContent = summary ?? "";
  const artifactLink = document.querySelector("#result-artifact");
  artifactLink.hidden = !artifactPath;
  if (artifactPath) {
    artifactLink.textContent = `Output: ${artifactPath}`;
    artifactLink.href = artifactPath;
  }
  const errorBox = document.querySelector("#result-error");
  errorBox.hidden = !error;
  errorBox.textContent = error ?? "";
  elements.resultDialog.showModal();
}

async function runAction(button, requestId, action) {
  button.disabled = true;
  button.textContent = "Starting…";
  const requestCard = button.closest(".request-card");
  requestCard.querySelectorAll("[data-run]").forEach((actionButton) => {
    actionButton.disabled = true;
  });
  requestCard.querySelector(".status-chip").textContent = "running";
  requestCard.querySelector(".status-chip").classList.add("running");
  try {
    const response = await fetch(
      `/api/requests/${encodeURIComponent(requestId)}/run`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      },
    );
    const result = await response.json();
    await loadBoard();
    showResult({
      title: response.ok ? "Request complete" : "Request needs attention",
      summary: result.summary ?? result.error,
      artifactPath: result.artifactPath,
      error: response.ok ? undefined : result.error,
    });
  } catch (error) {
    await loadBoard();
    showResult({ title: "Could not run request", error: error.message });
  }
}

document.querySelector("#refresh-button").addEventListener("click", loadBoard);
document.querySelector("#new-request-button").addEventListener("click", () => {
  const issue = board.issues[0]?.issue;
  if (issue) openComposer(issue);
});
document.querySelector("#close-compose").addEventListener(
  "click",
  () => elements.composeDialog.close(),
);
document.querySelector("#close-result").addEventListener(
  "click",
  () => elements.resultDialog.close(),
);
elements.composeForm.addEventListener("submit", saveRequest);
elements.inboxCards.addEventListener("click", (event) => {
  const card = event.target.closest("[data-issue]");
  if (!card) return;
  const issueNumber = Number(card.dataset.issue);
  const issue = board.issues.find((item) => item.issue.number === issueNumber)
    ?.issue;
  if (issue) openComposer(issue);
});
elements.inboxCards.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    event.target.closest("[data-issue]")?.click();
  }
});
document.querySelector(".board-grid").addEventListener("click", (event) => {
  const actionButton = event.target.closest("[data-run]");
  if (actionButton) {
    const card = actionButton.closest("[data-request]");
    runAction(actionButton, card.dataset.request, actionButton.dataset.run);
    return;
  }
  const artifactButton = event.target.closest("[data-artifact]");
  if (artifactButton) {
    const requestId = artifactButton.dataset.artifact;
    showResult({
      title: "Request output",
      summary: "Open the saved workflow output in a new tab.",
      artifactPath: `/api/requests/${encodeURIComponent(requestId)}/artifact`,
    });
  }
});

loadBoard();
