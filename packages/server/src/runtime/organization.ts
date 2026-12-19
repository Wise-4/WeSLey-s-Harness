import type { ExecutionNode, OrganizationState, ReviewRequestBinding, RoleProfile } from "@myharness/shared";
import type { RoomRecord, Store } from "../storage/store.js";
import type { DeliveryService } from "./delivery-service.js";
import { DirectTurn } from "./direct-turn.js";
import { EngineeringLoop } from "./engineering-loop.js";
import type { QueueWorkers } from "./organization-context.js";
import type { RoomStateOperations } from "./room-state.js";
import type { TurnRunner } from "./turn-runner.js";
import type { Job } from "./turn-types.js";
import { WorkerOrchestrator } from "./worker-orchestrator.js";

export type { VerificationHistory } from "./organization-context.js";

export function interruptOrganization(org?: OrganizationState): OrganizationState | undefined {
  if (!org) return;
  const nodes = org.nodes.map((node): ExecutionNode => {
    if (node.status !== "running") return node;
    const detail = "Worker workspace setup was interrupted";
    return { ...node, status: "stopped", endedAt: Date.now(),
      ...(node.workerStage === "running" && { workerStage: "interrupted" }),
      ...(node.workerSetup?.status === "running" && { workerSetup: { status: "interrupted", detail }, progress: detail }),
    };
  });
  return { ...org, nodes };
}

export class Organization {
  private readonly directTurn: DirectTurn;
  private readonly workers: WorkerOrchestrator;
  private readonly engineeringLoop: EngineeringLoop;

  constructor(turns: TurnRunner, delivery: DeliveryService, rooms: RoomStateOperations,
    role: (id: string) => RoleProfile, store: Store, dataDir: string) {
    const queueWorkers: QueueWorkers = (...args) => this.workers.queueWorkers(...args);
    this.workers = new WorkerOrchestrator(turns, delivery, rooms, role, store, dataDir, queueWorkers);
    this.directTurn = new DirectTurn(turns, delivery, rooms, role, store, dataDir, queueWorkers);
    this.engineeringLoop = new EngineeringLoop(turns, delivery, rooms, role, store, dataDir, queueWorkers, this.directTurn, this.workers);
  }

  async direct(job: Job, role: RoleProfile, prompt: string,
    { access = "edit", allowActions = true, conditionCheck = false, reviewBinding }: { access?: "edit" | "readonly"; allowActions?: boolean; conditionCheck?: boolean; reviewBinding?: ReviewRequestBinding } = {}) {
    return this.directTurn.direct(job, role, prompt, { access, allowActions, conditionCheck, reviewBinding });
  }

  async run(job: Job) {
    return this.engineeringLoop.run(job);
  }

  reconcileWorkers(room: RoomRecord, org: OrganizationState, inspectParent: boolean): Promise<OrganizationState> {
    return this.workers.reconcileWorkers(room, org, inspectParent);
  }

  childDiff(roomId: string, nodeId: string, dataDir: string) {
    return this.workers.childDiff(roomId, nodeId, dataDir);
  }

  verificationDiff(roomId: string, refId: string) {
    return this.workers.verificationDiff(roomId, refId);
  }

  retainedChildren(roomId: string) {
    return this.workers.retainedChildren(roomId);
  }
}
