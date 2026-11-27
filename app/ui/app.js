const $ = id => document.getElementById(id);
let status = null;

function show(id) {
    for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
}

function addStep(text) {
    const steps = $("steps");
    if (steps.lastElementChild) steps.lastElementChild.classList.add("done");
    const li = document.createElement("li");
    li.textContent = text;
    steps.appendChild(li);
}

async function refresh() {
    show("loading");
    status = await window.lyusic.status();
    $("key-saved").hidden = !status.hasKey;
    $("patched-note").hidden = !status.patched;
    $("install").textContent = status.patched ? "Install again" : "Install";
    $("store-note").hidden = !status.store;
    show("setup");
}

async function run(key) {
    $("steps").replaceChildren();
    show("working");
    const result = await window.lyusic.install({ key });
    if (result && result.done) return show("done");
    const [first, ...rest] = ((result && result.error) || "Something went wrong.").split("\n");
    $("error-message").textContent = first;
    $("error-details").textContent = rest.join("\n");
    $("error").querySelector("details").hidden = rest.length === 0;
    show("error");
}

$("install").addEventListener("click", () => {
    const key = $("key").value.trim();
    if (!key && !status.hasKey) {
        $("key").classList.add("invalid");
        $("key").focus();
        return;
    }
    run(key);
});
$("key").addEventListener("input", () => $("key").classList.remove("invalid"));
$("close").addEventListener("click", () => window.close());
$("retry").addEventListener("click", refresh);
document.addEventListener("click", e => {
    const link = e.target.closest("[data-url]");
    if (link) { e.preventDefault(); window.lyusic.openExternal(link.dataset.url); }
});
window.lyusic.onStep(addStep);

refresh();
