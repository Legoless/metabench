// Exit reason for one landing-page sample row, from its completion (0–100) and
// failure notes. A provider refusal is `model_refusal`, and a run the operator
// cut early or skipped before the agent had its turn is `infra_error`: neither
// is a coding outcome, so the viewer excludes both from every stat block
// (UNSCORED_EXIT_REASONS) instead of scoring them 0%. An agent that ran long and
// was then stopped ran out of clock, which is a graded `agent_error`.
export function sampleExitReason(completion: number, failureReasons: string[]): string {
  if (failureReasons.some((f) => /refused/i.test(f))) return "model_refusal";
  if (failureReasons.some((f) => /\b(cut early|skipped) alongside\b/i.test(f))) return "infra_error";
  return completion < 100 || failureReasons.length > 0 ? "agent_error" : "success";
}
