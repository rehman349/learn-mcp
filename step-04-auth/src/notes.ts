import { tenantNoteKey, tenantNotePrefix } from "./tenant";

export const NOTE_TAGS = [
  "follow-up",
  "pricing",
  "order",
  "support",
  "general",
] as const;

export type NoteTag = (typeof NOTE_TAGS)[number];

export interface NoteScope {
  orgId: string;
  userId: string;
}

export interface AccountNote {
  id: string;
  account: string;
  title: string;
  body: string;
  tag: NoteTag;
  createdAt: string;
}

export interface AccountNoteSummary {
  id: string;
  account: string;
  title: string;
  tag: NoteTag;
  createdAt: string;
}

export interface CreateNoteInput {
  account: string;
  title: string;
  body: string;
  tag: NoteTag;
}

export interface ListNotesFilter {
  tag?: NoteTag;
  account?: string;
  limit: number;
}

export interface ListNotesResult {
  totalMatched: number;
  returnedCount: number;
  notes: AccountNoteSummary[];
}

const MAX_LIST_PAGES = 10;

export function noteUri(id: string): string {
  return `note://${id}`;
}

export function formatNoteMarkdown(note: AccountNote): string {
  return [
    `# ${note.title}`,
    "",
    `- Account: ${note.account}`,
    `- ID: ${note.id}`,
    `- Tag: ${note.tag}`,
    `- Created: ${note.createdAt}`,
    "",
    note.body,
  ].join("\n");
}

function generateNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function isNoteTag(value: unknown): value is NoteTag {
  return (
    typeof value === "string" &&
    (NOTE_TAGS as readonly string[]).includes(value)
  );
}

function isAccountNoteSummary(value: unknown): value is AccountNoteSummary {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    typeof record.account === "string" &&
    typeof record.title === "string" &&
    isNoteTag(record.tag) &&
    typeof record.createdAt === "string"
  );
}

function toSummary(note: AccountNote): AccountNoteSummary {
  return {
    id: note.id,
    account: note.account,
    title: note.title,
    tag: note.tag,
    createdAt: note.createdAt,
  };
}

export async function createNote(
  kv: KVNamespace,
  scope: NoteScope,
  input: CreateNoteInput,
): Promise<AccountNote> {
  const note: AccountNote = {
    id: generateNoteId(),
    account: input.account,
    title: input.title,
    body: input.body,
    tag: input.tag,
    createdAt: new Date().toISOString(),
  };

  await kv.put(
    tenantNoteKey(scope.orgId, scope.userId, note.id),
    JSON.stringify(note),
    {
      metadata: toSummary(note),
    },
  );

  return note;
}

export async function getNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<AccountNote | null> {
  const note = await kv.get<AccountNote>(
    tenantNoteKey(scope.orgId, scope.userId, id),
    "json",
  );
  return note ?? null;
}

export async function listAllNotes(
  kv: KVNamespace,
  scope: NoteScope,
): Promise<AccountNoteSummary[]> {
  const prefix = tenantNotePrefix(scope.orgId, scope.userId);
  const summaries: AccountNoteSummary[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const listed = await kv.list<AccountNoteSummary>({
      prefix,
      cursor,
    });

    for (const entry of listed.keys) {
      if (isAccountNoteSummary(entry.metadata)) {
        summaries.push(entry.metadata);
      } else {
        const stored = await kv.get<AccountNote>(entry.name, "json");
        if (stored) {
          summaries.push(toSummary(stored));
        }
      }
    }

    if (listed.list_complete) {
      break;
    }
    cursor = listed.cursor;
  }

  return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listNotes(
  kv: KVNamespace,
  scope: NoteScope,
  filter: ListNotesFilter,
): Promise<ListNotesResult> {
  const summaries = await listAllNotes(kv, scope);
  const normalizedAccount = filter.account?.toLowerCase();
  const matched = summaries.filter((summary) => {
    if (filter.tag && summary.tag !== filter.tag) {
      return false;
    }
    if (
      normalizedAccount &&
      !summary.account.toLowerCase().includes(normalizedAccount)
    ) {
      return false;
    }
    return true;
  });

  const limited = matched.slice(0, filter.limit);

  return {
    totalMatched: matched.length,
    returnedCount: limited.length,
    notes: limited,
  };
}

export async function deleteNote(
  kv: KVNamespace,
  scope: NoteScope,
  id: string,
): Promise<AccountNote | null> {
  const existing = await getNote(kv, scope, id);
  if (!existing) {
    return null;
  }

  await kv.delete(tenantNoteKey(scope.orgId, scope.userId, id));
  return existing;
}
