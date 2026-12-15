const projects = {
  global: {
    rows: [["docs","Global",8],["issues","Global",12]],
    note: "Every project inherits these two MCPs. Select Atlas or Orbit to see which tools its agents receive."
  },
  atlas: {
    rows: [["docs","Global",8],["issues","Atlas",5],["metrics","Atlas",6]],
    note: "Atlas keeps the shared docs, replaces issues with a read-only connection and adds its own metrics tools."
  },
  orbit: {
    rows: [["docs","Global",8]],
    note: "Orbit hides issues. Its agents can search the shared docs, but they cannot use the issue tracker or Atlas metrics."
  }
};
const buttons = document.querySelectorAll(".switch button");
for (const button of buttons) {
  button.addEventListener("click", () => {
    for (const other of buttons) other.setAttribute("aria-pressed", String(other === button));
    const { rows, note } = projects[button.dataset.scope];
    const body = document.querySelector("tbody");
    body.replaceChildren();
    for (const [name, scope, count] of rows) {
      const row = body.insertRow();
      row.insertCell().textContent = name;
      const badge = document.createElement("span");
      badge.className = scope === "Global" ? "badge" : "badge local";
      badge.textContent = scope;
      row.insertCell().append(badge);
      const status = row.insertCell();
      status.className = "ok";
      status.textContent = "Connected";
      row.insertCell().textContent = count;
    }
    document.querySelector("#note").textContent = note;
  });
}
buttons[0].click();
