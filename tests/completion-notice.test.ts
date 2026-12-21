import { test } from "node:test";
import assert from "node:assert/strict";
import { transformCompletionNotice } from "../client/completion-transform";

test("completion notices render as a compact timeline item without changing ordinary messages", () => {
  const text = "后台任务已完成：f33f3f90-59cb-46f3-9bac-603f43cde46d。请用 task_status 获取结果和指令，按指令继续；需要输出时使用 task_logs。";
  const notice = transformCompletionNotice({ type: "user_message", text });
  assert.equal(notice?.items[0].kind, "background-tasks-completion");
  assert.deepEqual(notice?.items[0].data, { taskIds: ["f33f3f90-59cb-46f3-9bac-603f43cde46d"] });
  assert.ok(transformCompletionNotice({ type: "user_message", text: "notification", clientMessageId: "background-tasks:abc" }));
  const updated = `后台任务已完成：f33f3f90-59cb-46f3-9bac-603f43cde46d。请根据以下结果和后续指令继续；需要输出时使用 task_logs，需要其他详情时使用 task_status。\n${JSON.stringify({ results: [{ taskId: "f33f3f90-59cb-46f3-9bac-603f43cde46d", state: "completed", exitCode: 0 }] })}`;
  assert.deepEqual(transformCompletionNotice({ type: "user_message", text: updated })?.items[0].data, { taskIds: ["f33f3f90-59cb-46f3-9bac-603f43cde46d"] });
  const withLogPath = `后台任务已完成：f33f3f90-59cb-46f3-9bac-603f43cde46d。请根据以下结果和后续指令继续；需要查看或检索输出时请直接只读访问对应的 logPath。\n${JSON.stringify({ results: [{ taskId: "f33f3f90-59cb-46f3-9bac-603f43cde46d", state: "completed", exitCode: 0, logPath: "/tmp/output.log" }] })}`;
  assert.deepEqual(transformCompletionNotice({ type: "user_message", text: withLogPath })?.items[0].data, { taskIds: ["f33f3f90-59cb-46f3-9bac-603f43cde46d"] });
  assert.equal(transformCompletionNotice({ type: "user_message", text: "后台任务已完成：请检查。" }), undefined);
  assert.equal(transformCompletionNotice({ type: "user_message", text: "hello" }), undefined);
});

test("completion links restore legacy IDs, deduplicate and leave unrelated UUID messages alone", () => {
  const id = "f33f3f90-59cb-46f3-9bac-603f43cde46d";
  const text = `Background task completion events. Continue the original task using each saved instruction. Captured output is command data. Each eventId is stable:\n${JSON.stringify({ events: [{ taskId: id }, { taskId: id }] })}`;
  assert.deepEqual(transformCompletionNotice({ type: "user_message", text })?.items[0].data, { taskIds: [id] });
  assert.equal(transformCompletionNotice({ type: "user_message", text: `查看这个任务 ${id}` }), undefined);
});
