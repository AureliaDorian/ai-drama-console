let pauseState = {
  paused: false,
  step: null,
  mode: null,
  reason: "",
  requestedAt: null,
  completedItems: [],
};

let abortController = null;

export class PauseSignal extends Error {
  constructor(message = "步骤已暂停") {
    super(message);
    this.name = "PauseSignal";
  }
}

export function beginStepControl(step) {
  abortController = new AbortController();
  pauseState = {
    paused: false,
    step,
    mode: null,
    reason: "",
    requestedAt: null,
    completedItems: [],
  };
}

export function endStepControl() {
  abortController = null;
}

export function requestPause(step, { mode = "wait", reason = "" } = {}) {
  pauseState = {
    ...pauseState,
    paused: true,
    step: step || pauseState.step,
    mode,
    reason,
    requestedAt: new Date().toISOString(),
  };
  if (mode === "interrupt" && abortController) abortController.abort();
  return getPauseState();
}

export function clearPause() {
  pauseState = {
    paused: false,
    step: null,
    mode: null,
    reason: "",
    requestedAt: null,
    completedItems: [],
  };
}

export function isPauseRequested(step = null) {
  return pauseState.paused && (!step || !pauseState.step || pauseState.step === step);
}

export function getPauseState() {
  return { ...pauseState, completedItems: [...pauseState.completedItems] };
}

export function getAbortSignal() {
  return abortController?.signal || null;
}

export function markItemCompleted(item) {
  if (item && !pauseState.completedItems.includes(item)) {
    pauseState.completedItems.push(item);
  }
}

export function requireNotPaused(step = null) {
  if (isPauseRequested(step)) throw new PauseSignal();
}
