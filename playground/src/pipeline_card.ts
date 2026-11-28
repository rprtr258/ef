// pipeline_card.ts — the Pipeline card's stage row. ef's pipeline (lex →
// parse → check → CPS → codegen) runs inside one synchronous call per
// action (runWasmProgram / compileWithOps), so the only honest per-stage
// number would be fabricated weights; the card shows the real measured
// total of the last action.
import {fmtMs} from "./format.ts";
import {els} from "./state.ts";

export function renderStages(reset: boolean): void {
  els.stages.replaceChildren();
  const d = document.createElement("div");
  d.className = "stage";
  const dot = document.createElement("span");
  dot.className = "sdot";
  const nm = document.createElement("span");
  nm.className = "sname";
  nm.textContent = "Prepare";
  const ms = document.createElement("span");
  ms.className = "sms";
  ms.textContent = reset ? "—" : "";
  d.append(dot, nm, ms);
  els.stages.appendChild(d);
}

export function stagesBusy(): void {
  renderStages(false);
  const r = els.stages.children[0];
  r.className = "stage busy";
  const msEl = r.querySelector(".sms");
  if (msEl !== null) msEl.textContent = "…";
}

export function stagesDone(totalMs: number): void {
  const r = els.stages.children[0];
  r.className = "stage done";
  const msEl = r.querySelector(".sms");
  if (msEl !== null) msEl.textContent = fmtMs(Math.max(1, Math.round(totalMs)));
}

export function stagesError(): void {
  const r = els.stages.children[0];
  r.className = "stage err";
  const msEl = r.querySelector(".sms");
  if (msEl !== null) msEl.textContent = "×";
}
