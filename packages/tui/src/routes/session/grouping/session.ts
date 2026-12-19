import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { groupEntries, mergeGroups, splitGroups, type GroupNode } from "./tree"

export type PartRef = {
  messageID: string
  partID: string
}

export type CacheUsage = {
  read: number
  model: SessionMessageAssistant["model"]
}

export type SessionEntry =
  | { type: "message"; messageID: string }
  | { type: "compaction-queued"; inboxID: string }
  | { type: "part"; ref: PartRef }
  | { type: "assistant-footer"; messageID: string }
  | { type: "turn-usage"; messageIDs: string[]; previousCache?: CacheUsage }

export type GroupKind = "activity" | "reasoning" | "exploration" | "instructions"
export type SessionNode = GroupNode<SessionEntry, GroupKind>
export type SessionGroup = {
  type: "group"
  children: readonly GroupNode<SessionEntry, GroupKind>[]
  size: number
  completed: boolean
} & ({ kind: "reasoning" | "instructions" } | { kind: "exploration" | "activity"; pending: PartRef[] })

/** Experimental transcript detail; undefined selects the default production rules. */
export type Verbosity = "low" | "medium" | "high"
export const defaultVerbosity: Verbosity = "low"

export type SessionRow = SessionEntry | SessionGroup

export type AppendPart =
  | { type: "text" }
  | { type: "reasoning"; time?: { completed?: number } }
  | { type: "tool"; name: string }

export type ProjectionEntry = {
  entry: SessionEntry
  part?: AppendPart
  path?: readonly GroupKind[]
  closesPrevious?: boolean
}

/** Hydrate a fresh history batch in one pass rather than merging one leaf at a time. */
export function projectEntries(entries: ProjectionEntry[]): SessionRow[] {
  const nodes = groupEntries(entries, (item) => item.path ?? [])
  return nodes.map((node, index) => {
    if (node.type === "entry") return node.entry.entry
    const next = nodes[index + 1]
    const completed =
      (next !== undefined && (next.type === "group" || next.entry.closesPrevious !== false)) ||
      (node.kind === "reasoning" &&
        node.children.every(
          (child) =>
            child.type === "entry" &&
            child.entry.part?.type === "reasoning" &&
            child.entry.part.time?.completed !== undefined,
        ))
    return sessionGroup({ ...node, children: node.children.map(unwrap) }, completed)
  })
}

function sessionGroup(node: Extract<SessionNode, { type: "group" }>, completed: boolean): SessionGroup {
  if (node.kind === "exploration" || node.kind === "activity")
    return { ...node, kind: node.kind, pending: [], completed }
  return { ...node, kind: node.kind, completed }
}

function unwrap(node: GroupNode<ProjectionEntry, GroupKind>): GroupNode<SessionEntry, GroupKind> {
  if (node.type === "entry") return { ...node, entry: node.entry.entry }
  return { ...node, children: node.children.map(unwrap) }
}

const explorationTools = new Set(["read", "glob", "grep", "webfetch", "websearch"])

/**
 * Grouping path for an assistant part. Adjacent thoughts group, as do reads, searches
 * and web fetches. Low wraps every run of tools and thoughts in one activity summary.
 * Questions always stand alone.
 */
export function partPath(part: AppendPart, verbosity: Verbosity): readonly GroupKind[] {
  if (part.type === "tool" && part.name.toLowerCase() === "question") return []
  const activity: GroupKind[] = verbosity === "low" && part.type !== "text" ? ["activity"] : []
  if (part.type === "reasoning") return [...activity, "reasoning"]
  if (part.type === "tool" && explorationTools.has(part.name.toLowerCase())) return [...activity, "exploration"]
  return activity
}

/** Instruction loads group; other messages stand alone. */
export function messagePath(message: SessionMessageInfo, verbosity: Verbosity): readonly GroupKind[] {
  if (instructionPaths(message).length === 0) return []
  return verbosity === "low" ? ["activity", "instructions"] : ["instructions"]
}

/** Files loaded by an instruction message; one load can carry several. */
export function instructionPaths(message: SessionMessageInfo | undefined): string[] {
  if (message?.type !== "synthetic") return []
  const instruction = message.metadata?.instruction
  if (typeof instruction !== "object" || instruction === null || Array.isArray(instruction)) return []
  return Array.isArray(instruction.paths)
    ? instruction.paths.filter((path): path is string => typeof path === "string")
    : []
}

/** Production rules only: keep lifecycle/status decisions outside the tree engine. */
export function append(
  rows: SessionRow[],
  ref: PartRef,
  part: AppendPart,
  index = rows.length,
  verbosity = defaultVerbosity,
) {
  const [node] = groupEntries<SessionEntry, GroupKind>([{ type: "part", ref }], () => partPath(part, verbosity))
  if (node.type === "entry") {
    completePrevious(rows, index)
    rows.splice(index, 0, node.entry)
    return
  }
  const previous = rows[index - 1]
  if (previous?.type === "group" && previous.kind === node.kind) {
    // Permission-blocked tools remain at the end, just as the former refs/pending
    // partition did. Inserting a new ref must precede those blocked tools.
    const pending = previous.kind === "exploration" ? previous.pending.length : 0
    const [left, right] = splitGroups([previous], previous.size - pending)
    const [merged] = mergeGroups(mergeGroups(left, [node]), right)
    if (merged.type !== "group") throw new Error("Expected merged session group")
    previous.children = merged.children
    previous.size = merged.size
    if (part.type === "reasoning") previous.completed &&= part.time?.completed !== undefined
    return
  }
  completePrevious(rows, index)
  rows.splice(
    index,
    0,
    sessionGroup(node, node.kind === "reasoning" && part.type === "reasoning" && part.time?.completed !== undefined),
  )
}

export function completePrevious(rows: SessionRow[], index = rows.length) {
  const previous = rows[index - 1]
  if (previous?.type === "group") previous.completed = true
}

/** Part references for an existing production subgroup, not a flat timeline. */
export function groupRefs(row: SessionGroup, includePending = false): PartRef[] {
  const pending = pendingRefs(row, includePending)
  const refs: PartRef[] = []
  visitPartRefs(row.children, (ref) => {
    if (!isPendingRef(pending, ref)) refs.push(ref)
  })
  return refs
}

/** Whether `ref` appears in the group's subtree; pending refs match only with `includePending`. */
export function groupHasPart(row: SessionGroup, ref: PartRef, includePending = false) {
  return containsPart(row.children, ref, pendingRefs(row, includePending))
}

/** First part reference in the group's subtree that is not pending. */
export function groupFirstRef(row: SessionGroup): PartRef | undefined {
  return firstPartRef(row.children, pendingRefs(row, false))
}

function pendingRefs(row: SessionGroup, includePending: boolean): readonly PartRef[] {
  if (includePending || (row.kind !== "exploration" && row.kind !== "activity")) return []
  return row.pending
}

function isPendingRef(pending: readonly PartRef[], ref: PartRef) {
  return pending.some((item) => item.messageID === ref.messageID && item.partID === ref.partID)
}

function visitPartRefs(nodes: readonly GroupNode<SessionEntry, GroupKind>[], visit: (ref: PartRef) => void) {
  nodes.forEach((node) => {
    if (node.type === "group") {
      visitPartRefs(node.children, visit)
      return
    }
    if (node.entry.type === "part") visit(node.entry.ref)
  })
}

function containsPart(
  nodes: readonly GroupNode<SessionEntry, GroupKind>[],
  ref: PartRef,
  pending: readonly PartRef[],
): boolean {
  return nodes.some((node) => {
    if (node.type === "group") return containsPart(node.children, ref, pending)
    if (node.entry.type !== "part") return false
    const item = node.entry.ref
    return item.messageID === ref.messageID && item.partID === ref.partID && !isPendingRef(pending, item)
  })
}

function firstPartRef(
  nodes: readonly GroupNode<SessionEntry, GroupKind>[],
  pending: readonly PartRef[],
): PartRef | undefined {
  for (const node of nodes) {
    if (node.type === "group") {
      const ref = firstPartRef(node.children, pending)
      if (ref) return ref
      continue
    }
    if (node.entry.type !== "part") continue
    if (!isPendingRef(pending, node.entry.ref)) return node.entry.ref
  }
}

export function partitionPending(rows: SessionRow[], pending: Set<string>) {
  rows.forEach((row) => {
    if (row.type !== "group" || (row.kind !== "exploration" && row.kind !== "activity")) return
    // The production exploration rule creates direct part children. Preserve the
    // existing stable partition order when permissions are admitted or dismissed.
    // Activity groups render blocked tools outside the summary without reordering.
    if (row.kind === "exploration") {
      const blocked = (node: GroupNode<SessionEntry, GroupKind>) =>
        node.type === "entry" && node.entry.type === "part" && pending.has(node.entry.ref.partID)
      row.children = [...row.children.filter((node) => !blocked(node)), ...row.children.filter(blocked)]
    }
    const refs: PartRef[] = []
    visitPartRefs(row.children, (ref) => {
      if (pending.has(ref.partID)) refs.push(ref)
    })
    row.pending = refs
  })
}

export function hasPart(rows: SessionRow[], ref: PartRef) {
  return rows.some((row) => {
    if (row.type === "part") return row.ref.messageID === ref.messageID && row.ref.partID === ref.partID
    if (row.type !== "group") return false
    return groupHasPart(row, ref, true)
  })
}
