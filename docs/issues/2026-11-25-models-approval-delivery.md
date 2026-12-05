# Approval delivery needs a shared execution binding and receipt

Xpod uses `@undefineds.co/models` 0.2.63 for Pod approvals. The shared Approval resource records the decision, its author, and `resolvedAt`. Its Session can reference a Run and execution revision. The current repository can commit a human decision but has no contract for recording which execution attempt received it.

## Reproduction

1. An execution device pauses for a tool approval and publishes the Approval in the Pod.
2. Approve it from another client while the execution device is offline.
3. Reconnect. The device delivers the decision to the native wait point, then disconnects before recording delivery in the Pod.
4. Reconnect again with the original attempt still active. The native wait point reports the decision as a duplicate. The device should acknowledge the existing decision without sending it to another attempt.
5. Repeat with a replacement execution attempt. The old decision must never reach the replacement, even if it opens an approval for the same tool or conversation.

## Shared contract needed

- The Approval needs an immutable execution binding. Evaluate whether its existing Session relation and the Session's Run/revision are sufficient when the Session revision can change. An opaque native conversation or tool ID must stay on the execution device.
- Provide a way for the assigned execution device to list unacknowledged decisions for its binding and conditionally acknowledge the exact Approval. Delivery and closure acknowledgements must preserve the human decision and be idempotent for that binding. An ended or expired wait point must be distinguishable from a delivered signal.
- Use the shared Approval repository for the change. Its conditional write must reject a stale version or a replaced binding. The [conditional-decision issue](2026-10-02-approval-conditional-update.md) describes the underlying versioned-write requirement.

Verification should cover an interrupted acknowledgement, duplicate delivery, a replacement execution attempt, two clients racing to acknowledge, and an old Approval without an execution binding. These checks apply to both local and cloud Pods.
