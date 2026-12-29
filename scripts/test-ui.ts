import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

async function main() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost",
  });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { renderHook, render, fireEvent, act, cleanup } = await import(
    "@testing-library/react"
  );
  const { useApiQuery } = await import("../src/lib/ui/use-api-query");
  const pending: {
    url: string;
    signal: AbortSignal;
    resolve: (r: Response) => void;
  }[] = [];
  globalThis.fetch = ((url: string, options: RequestInit) =>
    new Promise<Response>((resolve) => {
      pending.push({ url, signal: options.signal as AbortSignal, resolve });
    })) as typeof fetch;
  let passed = 0;
  function check(value: unknown, message: string) {
    assert.ok(value, message);
    passed++;
  }
  const { normalizeRole, can } = await import("../src/lib/ui/permissions");
  for (const value of [undefined, null, "", "OWNER", "admin"]) {
    check(normalizeRole(value) === null, "unresolved role remains unknown");
    check(!can(normalizeRole(value), "members:manage"), "unknown role cannot manage members");
    check(!can(normalizeRole(value), "tasks:read"), "unknown role receives no presentation permission");
  }
  for (const role of ["ADMIN", "MANAGER", "MEMBER"] as const) {
    check(normalizeRole(role) === role, "valid role preserved");
    check(can(role, "tasks:read"), "valid role can read tasks");
    check(can(role, "members:manage") === (role === "ADMIN"), "member management remains admin only");
  }
  async function answer(index: number, body: unknown, status = 200) {
    await act(async () =>
      pending[index].resolve(new Response(JSON.stringify(body), { status })),
    );
  }
  const { result, rerender, unmount } = renderHook(
    ({ url, scope }) =>
      useApiQuery<{ name: string }>(url, "Unavailable", scope),
    { initialProps: { url: "/a" as string | null, scope: "tenant-a" } },
  );
  check(result.current.loading, "initial request loads");
  await answer(0, { name: "A" });
  check(
    result.current.data?.name === "A" && !result.current.loading,
    "completed request renders",
  );
  rerender({ url: "/b", scope: "tenant-a" });
  check(
    result.current.loading && result.current.data === null,
    "key change immediately hides old data",
  );
  rerender({ url: "/c", scope: "tenant-a" });
  check(pending[1].signal.aborted, "obsolete request aborted");
  await answer(2, { name: "C" });
  await answer(1, { name: "B" });
  check(
    result.current.data?.name === "C",
    "late obsolete response cannot replace current result",
  );
  rerender({ url: "/c", scope: "tenant-b" });
  check(
    result.current.data === null && result.current.loading,
    "tenant change invalidates identical URL",
  );
  await answer(3, { error: { message: "Forbidden", code: "forbidden" } }, 403);
  check(
    result.current.error === "Forbidden" && !result.current.loading,
    "failure displayed",
  );
  let reload: Promise<void>;
  act(() => {
    reload = result.current.reload();
  });
  check(
    result.current.loading && result.current.error === null,
    "retry clears error and loads",
  );
  await answer(4, { name: "Recovered" });
  await reload!;
  check(
    result.current.data?.name === "Recovered",
    "retry resolves with new data",
  );
  rerender({ url: null, scope: "tenant-b" });
  check(
    !result.current.loading && result.current.data === null,
    "disabled query hides stale data",
  );
  rerender({ url: "/d", scope: "tenant-b" });
  unmount();
  check(pending[5].signal.aborted, "unmount cancels outstanding request");
  await answer(5, { name: "late" });
  cleanup();
  const { useProjectView } = await import("../src/lib/ui/use-project-view");
  const view = renderHook(({ id }) => useProjectView(id), {
    initialProps: { id: "alpha" },
  });
  check(view.result.current.viewType === "BOARD", "default project view");
  act(() => view.result.current.setViewType("TABLE"));
  check(
    view.result.current.viewType === "TABLE",
    "view change updates immediately",
  );
  view.rerender({ id: "beta" });
  check(
    view.result.current.viewType === "BOARD",
    "project switch uses independent preferences",
  );
  view.rerender({ id: "alpha" });
  check(
    view.result.current.viewType === "TABLE",
    "project preferences restored",
  );
  act(() => {
    window.localStorage.setItem("project-os:view:alpha", "broken");
    window.dispatchEvent(new Event("storage"));
  });
  check(
    view.result.current.viewType === "BOARD",
    "corrupt storage recovers to defaults",
  );
  act(() =>
    view.result.current.setView("LIST", {
      ...view.result.current.viewConfig,
      groupBy: "priority",
    }),
  );
  check(
    view.result.current.viewType === "LIST" &&
      view.result.current.viewConfig.groupBy === "priority",
    "saved view type and config updated atomically",
  );
  const storagePrototype = Object.getPrototypeOf(window.localStorage);
  const originalSetItem = storagePrototype.setItem;
  storagePrototype.setItem = () => {
    throw new Error("Quota exceeded");
  };
  try {
    act(() => view.result.current.setViewType("TIMELINE"));
    check(
      view.result.current.viewType === "TIMELINE",
      "storage write failure preserves current session edits",
    );
  } finally {
    storagePrototype.setItem = originalSetItem;
  }
  cleanup();
  const React = await import("react");
  const { CreateTaskForm } = await import(
    "../src/components/projects/create-task-form"
  );
  const props = {
    role: "ADMIN" as const,
    project: {
      id: "p",
      name: "Project",
      description: null,
      startDate: null,
      endDate: null,
      status: "ACTIVE" as const,
      createdAt: "",
      updatedAt: "",
    },
    members: [],
    onCreated: () => {},
    onError: () => {},
  };
  const form = render(
    React.createElement(CreateTaskForm, { ...props, initialTitle: "" }),
  );
  form.rerender(
    React.createElement(CreateTaskForm, { ...props, initialTitle: "AI draft" }),
  );
  const input = form.getByRole("textbox", {
    name: "Task title",
  }) as HTMLInputElement;
  check(input.value === "AI draft", "late AI draft prefills title");
  fireEvent.change(input, { target: { value: "User edit" } });
  form.rerender(
    React.createElement(CreateTaskForm, { ...props, initialTitle: "" }),
  );
  check(input.value === "User edit", "cleared draft does not erase edits");
  form.rerender(
    React.createElement(CreateTaskForm, {
      ...props,
      initialTitle: "New draft",
    }),
  );
  check(input.value === "New draft", "fresh draft replaces old handoff");
  cleanup();
  Object.assign(globalThis, {sessionStorage: dom.window.sessionStorage});
  const {saveTaskDraft, readTaskDraft} = await import("../src/lib/ui/task-draft");
  const draft = {title: "Review", description: "Keep details", priority: "HIGH" as const, dueDate: "2026-11-06", notes: ""};
  const draftId = saveTaskDraft("p", draft);
  check(readTaskDraft(draftId, "p")?.description === draft.description, "draft handoff preserves description");
  check(readTaskDraft(draftId, "other") === null, "draft cannot cross projects");
  dom.window.sessionStorage.setItem(`projectos:task-draft:${draftId}`, "invalid json");
  check(readTaskDraft(draftId, "p") === null, "malformed draft rejected");
  const {SimulationResultPanel} = await import("../src/components/simulation/SimulationDiff");
  const simulation = {
    status: "simulated" as const, interpretedIntent: "Review task", narration: "Deterministic summary.",
    aiProvenance: {interpretation: "fallback" as const, narration: "fallback" as const},
    change: {type: "task_status" as const, taskId: "t", status: "DONE" as const},
    changeDescription: {action: "Update task", fields: []}, snapshotToken: "token", proposalToken: "signed-proposal", reviewedAt: "2026-11-04T00:00:00Z",
    diff: {baseline: {score: 80, band: "Healthy" as const}, modified: {score: 80, band: "Healthy" as const}, healthDelta: 0, severity: "none" as const, verdict: "safe" as const, bandChanged: false, affectedTaskCount: 1, signalChanges: []},
  };
  const panel = render(React.createElement(SimulationResultPanel, {result: simulation, role: "ADMIN", applying: false, applyError: null, staleError: null, onApply() {}, onDiscard() {}}));
  check(panel.queryByText("AI narration", {exact: true}) === null, "fallback never labeled AI narration");
  check(Boolean(panel.getByText("Deterministic summary — AI narration unavailable")), "fallback visibly explained");
  cleanup();
  const removal = { ...simulation, change: { type: "task_remove" as const, taskId: "t" } };
  const managerRemoval = render(React.createElement(SimulationResultPanel, {result: removal, role: "MANAGER", applying: false, applyError: null, staleError: null, onApply() {}, onDiscard() {}}));
  check(managerRemoval.queryByText("Apply change", {exact: true}) === null, "manager cannot apply task deletion via simulation");
  cleanup();
  const { AiUnavailableNotice } = await import("../src/components/ai-unavailable-notice");
  for (const configured of [false, true]) {
    const notice = render(React.createElement(AiUnavailableNotice, {configured}));
    check(!!notice.getByRole("status"), "AI unavailable state has a visible status");
    check(notice.container.textContent?.includes(configured ? "No generated result" : "not enabled"), "unavailable status distinguishes configuration and failed output");
    check(notice.container.textContent?.includes("ordinary project tools remain available"), "unavailable AI preserves deterministic workflow guidance");
    cleanup();
  }
  const {useForecastStream} = await import("../src/lib/ui/use-forecast-stream");
  for (const status of [501, 502]) {
    let requests = 0;
    globalThis.fetch = (async () => { requests++; return new Response("{}", {status}); }) as typeof fetch;
    const hook = renderHook(() => useForecastStream("p"));
    await act(async () => {});
    check(hook.result.current.state === (status === 501 ? "unconfigured" : "unavailable"), "forecast exposes unavailable state instead of hiding");
    check(hook.result.current.forecast === "", "failed forecast has no generated text");
    await act(async () => {});
    check(requests === 1, "forecast failure does not automatically retry");
    cleanup();
  }
  for (const text of ["", "  ", "AI forecast from supplied metrics"]) {
    globalThis.fetch = (async () => new Response(text, {headers: {"content-type": "text/plain"}})) as typeof fetch;
    const hook = renderHook(() => useForecastStream("p"));
    await act(async () => {});
    check(hook.result.current.state === (text.trim() ? "done" : "unavailable"), "empty and valid forecast completion states differ");
    cleanup();
  }
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  globalThis.fetch = (async () => new Response(new ReadableStream({start(c) {streamController = c;}}))) as typeof fetch;
  const interrupted = renderHook(() => useForecastStream("p"));
  await act(async () => {});
  await act(async () => streamController.enqueue(new TextEncoder().encode("partial generated text")));
  check(interrupted.result.current.state === "streaming", "partial text remains pending");
  await act(async () => streamController.error(new Error("provider interrupted")));
  check(interrupted.result.current.state === "unavailable" && interrupted.result.current.forecast === "", "interrupted forecast discards incomplete text");
  cleanup();
  // Task selectors use names, not manual database IDs. Test the actual
  // workspace component and its unchanged simulate payload without Gemini.
  const { SimulationWorkspace } = await import("../src/components/simulation/SimulationWorkspace");
  const sentChanges: unknown[] = [];
  let taskReadFailure = false;
  let requestsMade: string[] = [];
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    requestsMade.push(url);
    if (url.endsWith("/simulate")) {
      sentChanges.push(JSON.parse(String(options.body)).change);
      return new Response(JSON.stringify({status:"needs_clarification",clarificationQuestion:"Review selection?"}));
    }
    if (url === "/api/v1/projects")
      return new Response(JSON.stringify({projects:[{id:"p",name:"Current project"},{id:"other",name:"Other project"}]}));
    if (url.endsWith("/other/tasks"))
      return new Response(JSON.stringify({tasks:[{id:"external",title:"External task",status:"TODO"}]}));
    if (url.endsWith("/p/tasks")) {
      if (taskReadFailure) return new Response(JSON.stringify({error:{code:"test",message:"Tasks unavailable"}}),{status:503});
      return new Response(JSON.stringify({tasks:[{id:"t1",title:"Database integration",status:"TODO"},{id:"t2",title:"Review",status:"DONE"}]}));
    }
    throw new Error("Unexpected test request");
  }) as typeof fetch;
  const workspace = render(React.createElement(SimulationWorkspace,{projectId:"p",role:"ADMIN",onApplied(){}}));
  await act(async()=>{});
  const selector = workspace.getByRole("combobox",{name:"Task",exact:true}) as HTMLSelectElement;
  check(selector.options.length===3 && selector.options[1].textContent?.includes("Database integration"),"task dropdown displays tenant/project task names");
  check((workspace.getByRole("button",{name:"Run simulation"}) as HTMLButtonElement).disabled,"cannot simulate before selecting a task");
  fireEvent.change(workspace.getByRole("textbox",{name:"Describe the scenario"}),{target:{value:"Complete Database integration"}});
  fireEvent.change(selector,{target:{value:"t1"}});
  await act(async()=>fireEvent.click(workspace.getByRole("button",{name:"Run simulation"})));
  check(JSON.stringify(sentChanges[0])===JSON.stringify({type:"task_status",taskId:"t1",status:"DONE"}),"named selector sends exact task ID in unchanged payload");
  cleanup();

  for(const type of ["task_reassign","task_due_date","task_remove"]) {
    const w=render(React.createElement(SimulationWorkspace,{projectId:"p",role:"ADMIN",onApplied(){}}));
    fireEvent.change(w.getByRole("combobox",{name:"Change type"}),{target:{value:type}});
    await act(async()=>{});
    check((w.getByRole("combobox",{name:"Task",exact:true}) as HTMLSelectElement).options.length===3,`${type} uses named task dropdown`);
    cleanup();
  }
  const dep=render(React.createElement(SimulationWorkspace,{projectId:"p",role:"ADMIN",onApplied(){}}));
  fireEvent.change(dep.getByRole("combobox",{name:"Change type"}),{target:{value:"dependency_add"}});
  await act(async()=>{});
  fireEvent.change(dep.getByRole("textbox",{name:"Describe the scenario"}),{target:{value:"Create external dependency"}});
  fireEvent.change(dep.getByRole("combobox",{name:"Source task",exact:true}),{target:{value:"t1"}});
  fireEvent.change(dep.getByRole("combobox",{name:"Target task",exact:true}),{target:{value:"t1"}});
  check((dep.getByRole("button",{name:"Run simulation"}) as HTMLButtonElement).disabled,"duplicate dependency endpoints are rejected");
  fireEvent.change(dep.getByRole("combobox",{name:"Target task project"}),{target:{value:"other"}});
  check((dep.getByRole("button",{name:"Run simulation"}) as HTMLButtonElement).disabled,"project switch resets selected endpoint");
  await act(async()=>{});
  fireEvent.change(dep.getByRole("combobox",{name:"Target task",exact:true}),{target:{value:"external"}});
  await act(async()=>fireEvent.click(dep.getByRole("button",{name:"Run simulation"})));
  check(JSON.stringify(sentChanges[1])===JSON.stringify({type:"dependency_add",sourceTaskId:"t1",targetTaskId:"external",depType:"BLOCKS"}),"cross-project dependency keeps both exact IDs");
  cleanup();
  taskReadFailure=true;
  const failed=render(React.createElement(SimulationWorkspace,{projectId:"p",role:"ADMIN",onApplied(){}}));
  await act(async()=>{});
  check((failed.getByRole("combobox",{name:"Task",exact:true}) as HTMLSelectElement).disabled,"failed task list cannot be submitted");
  check(!!failed.getByRole("alert"),"task load failure is visible");
  taskReadFailure=false;
  await act(async()=>fireEvent.click(failed.getByRole("button",{name:"Retry"})));
  check(!(failed.getByRole("combobox",{name:"Task",exact:true}) as HTMLSelectElement).disabled,"retry recovers task selector");
  cleanup();
  requestsMade=[];
  const member=render(React.createElement(SimulationWorkspace,{projectId:"p",role:"MEMBER",onApplied(){}}));
  await act(async()=>{});
  check(member.queryByRole("heading",{name:"What-If Simulation"}) === null && requestsMade.length===0,"member has no simulation controls or task picker requests");
  cleanup();
  console.log(`${passed} UI regression checks passed`);
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
