# Fan-out failure cases

- A fast seat overtakes a slow seat: their answers still join in job order. Each receives its own model, instructions, thinking level (off if omitted), and only the tools its roster grants, regardless of the caller's model tool filter.
- A provider rejection or unavailable model yields readable text in its own result without losing the sibling's answer. Long diagnostics are clipped, private reasoning and metadata are not included, and a detail repeating the reason is shown only once.
- A seat answers after 65 tool rounds even when the caller has a much lower turn cap.
- Aborting the caller stops a pending seat model request and leaves the child idle.
- Empty batches and blank seats or questions are refused. An unavailable last seat refuses the entire batch; no valid seat starts first.
- If the host stops after the batch joins but before the task completes, reopening the store rejoins the same children and settled submissions without running their models again.
- After a two-hour outage, a stored v1 plan's expired deadline and an admitted child's stored round cap do not block the batch. It rejoins the admitted submission and uses the original conversation for the remaining job.
