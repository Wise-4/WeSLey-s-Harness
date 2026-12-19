import type { MessageRouteInput } from "./message-route.js";
import type { MainlineProposal, ProposalOption, ProposalReference } from "./mainline.js";
import type { CommandSpec } from "./primitives.js";
import type { Delegation } from "./delegation-contract.js";
import type { HandoffSelection } from "./task-memory.js";

export type RoomFileSource = "repo" | "task";

export interface RoomFileDirectory {
  source: RoomFileSource;
  root: string;
  project?: string;
  projectName?: string;
  path: string;
  parent?: string;
  entries: Array<{ name: string; path: string; kind: "directory" | "file"; size?: number; previewable?: boolean }>;
  truncated: boolean;
}

export interface RoomFileContent {
  source: RoomFileSource;
  root: string;
  project?: string;
  projectName?: string;
  path: string;
  size: number;
  text: string;
  format: "markdown" | "code";
  language?: string;
}

export interface RoomFileReference {
  source: RoomFileSource;
  path: string;
  project?: string;
}

export interface RoomFileSearch {
  source: RoomFileSource;
  root: string;
  paths: string[];
  hits?: Array<{ project: string; projectName: string; path: string }>;
  truncated: boolean;
}

export const imageMimeTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export type ImageMimeType = typeof imageMimeTypes[number];
export const messageMediaLimits = { imageBytes: 5 * 1024 * 1024, images: 3, fileReferences: 12 } as const;

export type MessageDelivery =
  | { mode?: "queue" | "work" | "consult"; expectedEpoch?: never }
  | { mode: "steer"; expectedEpoch: number }
  | { mode: "supplement"; expectedEpoch: number };

export type MessageInput = MessageRouteInput & MessageDelivery & {
  proposal?: ProposalApproval;
  proposalRef?: ProposalReference;
  reviewEventId?: number;
  handoff?: HandoffSelection;
  requestId?: string;
  sourceEventIds?: number[];
  attachments?: MessageImageInput[];
  fileReferences?: RoomFileReference[];
  test?: CommandSpec;
  reviewTaskHead?: string;
};

export interface ProposalApproval extends ProposalReference {
  useExisting?: true;
  newBranch?: string;
  branch: string;
  head: string;
}

export interface RoomProposal extends ProposalReference {
  seq: number;
  summary: string;
  roleId: string;
  version: number;
  mainlineRevision?: number;
  goal?: string;
  basedOnEventId?: number;
  options?: ProposalOption[];
  unresolved?: string[];
  constraints?: string[];
  status?: MainlineProposal["status"];
  requireExplicitReview?: boolean;
  branches: Array<{ branch: string; head: string }>;
  bases?: Array<{ branch: string; head: string }>;
  newBranch?: string;
  baseBranch?: string;
  delegation?: Delegation;
  suggestedBranch?: string;
  targetIssue?: string;
}

export interface MessageImageInput {
  name: string;
  mimeType: ImageMimeType;
  data: string;
}

export interface MessageImage {
  id: string;
  name: string;
  mimeType: ImageMimeType;
  size: number;
}

export interface MessageMedia {
  attachments?: MessageImage[];
  fileReferences?: RoomFileReference[];
}
