import type { Tier, Via } from "../core/kernel.js";
import type { EventBus } from "./events.js";

export interface ApprovalRequest {
  id: number;
  digest: string;
  readback: string;
  tier: Tier;
  needsKey: boolean;
  taskId?: string;
  createdAt: number;
}

export interface ApprovalDecision {
  approved: boolean;
  via: Via;
}

type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalDecision>;

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timeout: NodeJS.Timeout;
}

/** Digest-bound approval broker. It never executes anything; it only returns a user decision for the kernel. */
export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly handler?: ApprovalHandler,
    private readonly events?: EventBus,
  ) {}

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((entry) => entry.request);
  }

  request(request: ApprovalRequest, timeoutMs = 10 * 60_000): Promise<ApprovalDecision> {
    if (this.pending.has(request.digest)) {
      this.events?.emit("approval.rejected", {
        digest: request.digest,
        reason: "an approval with the same digest is already pending",
        ...(request.taskId ? { taskId: request.taskId } : {}),
      });
      return Promise.resolve({ approved: false, via: "api" });
    }
    return new Promise((resolve) => {
      const finish = (decision: ApprovalDecision): void => {
        const entry = this.pending.get(request.digest);
        if (!entry) return;
        clearTimeout(entry.timeout);
        this.pending.delete(request.digest);
        this.events?.emit("approval.resolved", {
          digest: request.digest,
          approved: decision.approved,
          via: decision.via,
          ...(request.taskId ? { taskId: request.taskId } : {}),
        });
        resolve(decision);
      };
      const timeout = setTimeout(() => finish({ approved: false, via: "api" }), timeoutMs);
      timeout.unref();
      this.pending.set(request.digest, { request, resolve: finish, timeout });
      this.events?.emit("approval.requested", { ...request });
      if (this.handler) {
        void this.handler(request)
          .then(finish)
          .catch(() => finish({ approved: false, via: "api" }));
      }
    });
  }

  approve(digest: string, via: Via = "api"): boolean {
    const entry = this.pending.get(digest);
    if (!entry) return false;
    entry.resolve({ approved: true, via });
    return true;
  }

  decline(digest: string): boolean {
    const entry = this.pending.get(digest);
    if (!entry) return false;
    entry.resolve({ approved: false, via: "api" });
    return true;
  }

  cancelAll(): void {
    for (const digest of [...this.pending.keys()]) this.decline(digest);
  }
}
